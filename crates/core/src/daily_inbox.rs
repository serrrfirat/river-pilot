//! The morning inbox (`Config::daily`): once a day, from `HOUR` local time,
//! River Pilot puts an inbox item at the top of today's Daily and asks the
//! thread acting for the user (the app's Chief of Staff) to fill it. The
//! request carries what River Pilot itself knows (what waits on the user,
//! what runs, what finished since the last inbox, what the last inbox left
//! open); the thread adds what its own tools reach, such as the user's
//! connectors. What needs the user's decision goes on Needs you, like every
//! other decision; the inbox holds at most `daily::MAX_STEPS` items the user
//! does themselves, with the fuller picture on its subpage.

use std::{fmt::Write as _, time::Duration};

use anyhow::Result;
use chrono::{DateTime, Local, NaiveTime, TimeZone};
use serde_json::{Value, json};

use crate::{
    app::Core,
    daily::Inbox,
    model::{Placement, Status, Thread},
};

/// The local hour from which each day's inbox is asked for.
pub const HOUR: u32 = 7;
/// Most entries of each kind the request lists; the rest are counted.
const LISTED: usize = 12;

/// Asks for today's inbox once it is due. Called from the scheduler's
/// tick; checks at most once a minute.
pub fn inbox_if_due(core: &Core) -> Result<()> {
    static LAST: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
    {
        let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if last.is_some_and(|last| last.elapsed() < Duration::from_secs(60)) {
            return Ok(());
        }
        *last = Some(std::time::Instant::now());
    }
    inbox_if_due_at(core, Local::now())
}

/// `inbox_if_due` at `now`, without its once-a-minute guard: while Daily is
/// on, from `HOUR` plus this host's phase under half an hour, when the day
/// has had no inbox yet and a thread acting for the user runs on this host.
pub(crate) fn inbox_if_due_at(core: &Core, now: DateTime<Local>) -> Result<()> {
    if !core.state.config.lock().daily || now < starts(now, &core.state.host) {
        return Ok(());
    }
    let today = now.format("%Y-%m-%d").to_string();
    let (opened, chief, threads) = {
        let mut store = core.state.store.lock();
        if store.has_inbox(&today)? {
            return Ok(());
        }
        let threads = store.live_threads()?;
        let Some(chief) = acting_thread(&threads, &core.state.host).cloned() else {
            return Ok(());
        };
        let Some(opened) = store.open_inbox(&today, &chief.id)? else {
            return Ok(());
        };
        (opened, chief, threads)
    };
    core.emit("river-pilot-daily", ())?;
    crate::needs_human::reconcile(core)?;
    let needs =
        crate::peers::merged_needs(core, json!(core.state.reader.lock().listed_needs(None)?));
    let notices: Vec<String> = core
        .state
        .notices
        .lock()
        .iter()
        .map(|notice| notice.title.clone())
        .collect();
    let prompt = prompt(&Morning {
        now,
        opened: &opened,
        chief: &chief,
        threads: &threads,
        needs: needs.as_array().map(Vec::as_slice).unwrap_or_default(),
        notices: &notices,
    });
    let epochs = core.state.agent.epochs(&chief.id);
    crate::queue::submit(
        core,
        &chief.id,
        prompt.clone(),
        Vec::new(),
        Vec::new(),
        crate::queue::Delivery::Queue,
        crate::queue::RequestOrigin::Scheduled {
            notice: crate::message::Notice::Reminder { text: prompt },
            request: Some(crate::store::derived_id(&format!(
                "river-pilot daily inbox\n{today}"
            ))),
        },
        epochs,
    )?;
    Ok(())
}

/// When `now`'s day's inbox comes due on `host`: `HOUR` plus a fixed phase
/// under half an hour, so hosts in one time zone do not all start a turn in
/// the same second.
fn starts(now: DateTime<Local>, host: &str) -> DateTime<Local> {
    let phase = crate::sleep::phase(host, "daily inbox", Duration::from_secs(30 * 60));
    let hour = NaiveTime::from_hms_opt(HOUR, 0, 0).unwrap_or_default();
    let start = now.date_naive().and_time(hour);
    // The night a clock springs forward may skip the hour: take the
    // earliest instant it maps to, or the hour after.
    let start = Local
        .from_local_datetime(&start)
        .earliest()
        .or_else(|| {
            Local
                .from_local_datetime(&(start + chrono::TimeDelta::hours(1)))
                .earliest()
        })
        .unwrap_or(now);
    start + chrono::TimeDelta::milliseconds(phase.as_millis() as i64)
}

/// The thread acting for the user that this host runs, chosen as the app
/// chooses its Chief of Staff: an active persistent one, else an active
/// one, else any not retired.
pub(crate) fn acting_thread<'a>(threads: &'a [Thread], host: &str) -> Option<&'a Thread> {
    let acting: Vec<&Thread> = threads
        .iter()
        .filter(|thread| {
            thread.delegate
                && !thread.deleted
                && !thread.memory_agent
                && thread.moved_to.is_none()
                && thread.published.is_none()
                && thread.placement != Placement::Retired
        })
        .collect();
    let chosen = acting
        .iter()
        .find(|thread| thread.placement == Placement::Active && thread.persistent.is_some())
        .or_else(|| {
            acting
                .iter()
                .find(|thread| thread.placement == Placement::Active)
        })
        .or_else(|| acting.first())
        .copied()?;
    (chosen.host == host).then_some(chosen)
}

/// What the morning's request is written from.
pub(crate) struct Morning<'a> {
    pub now: DateTime<Local>,
    pub opened: &'a Inbox,
    pub chief: &'a Thread,
    pub threads: &'a [Thread],
    /// `river-pilot-needs-human` entries, every host's.
    pub needs: &'a [Value],
    /// River Pilot's own cards on Needs you, by title.
    pub notices: &'a [String],
}

/// The request that asks the thread acting for the user to write the inbox.
pub(crate) fn prompt(morning: &Morning) -> String {
    let Morning {
        now,
        opened,
        chief,
        threads,
        needs,
        notices,
    } = morning;
    let block = &opened.block;
    let day = now.format("%A, %B %-d");
    let short = now.format("%a %b %-d");
    // Finished since the last inbox, or in the last day.
    let since = opened.last.as_ref().map_or_else(
        || {
            (now.with_timezone(&chrono::Utc) - chrono::TimeDelta::days(1))
                .format("%Y-%m-%dT%H:%M:%S%.3fZ")
                .to_string()
        },
        |last| last.at.clone(),
    );
    let since_words = opened.last.as_ref().map_or_else(
        || "in the last day".to_owned(),
        |last| format!("since the last inbox ({})", local_words(&last.at)),
    );
    let others = |thread: &&Thread| thread.id != chief.id && !thread.memory_agent;

    let mut known = String::new();
    let waiting: Vec<String> = needs
        .iter()
        .filter(|need| need["dismissed"] != true)
        .map(need_line)
        .collect();
    section(&mut known, "Waiting on the user on Needs you", &waiting);
    let notices: Vec<String> = notices
        .iter()
        .map(|title| format!("- {}", one_line(title)))
        .collect();
    section(
        &mut known,
        "River Pilot's own notices on Needs you",
        &notices,
    );
    let running: Vec<String> = threads
        .iter()
        .filter(others)
        .filter(|thread| matches!(thread.status, Status::Running | Status::Delegating))
        .map(|thread| format!("- {}", link(thread)))
        .collect();
    section(&mut known, "Running now", &running);
    let mut finished: Vec<&Thread> = threads
        .iter()
        .filter(others)
        .filter(|thread| !thread.status.busy() && thread.last_used_at >= since)
        .collect();
    finished.sort_by(|a, b| b.last_used_at.cmp(&a.last_used_at));
    let finished: Vec<String> = finished
        .into_iter()
        .map(|thread| {
            let state = match (thread.status, thread.placement) {
                (Status::Failed, _) => " (failed)",
                (Status::Killed, _) => " (stopped)",
                (_, Placement::Retired) => " (marked finished)",
                _ => "",
            };
            format!("- {}{state}", link(thread))
        })
        .collect();
    section(
        &mut known,
        &format!("Threads that ended a turn {since_words}"),
        &finished,
    );
    if let Some(last) = &opened.last {
        let open: Vec<String> = last.open.iter().map(|text| format!("- {text}")).collect();
        section(
            &mut known,
            &format!("Still unticked on the last inbox ({})", last.date),
            &open,
        );
    }
    if known.is_empty() {
        known.push_str("Nothing waits on the user, runs, or ended a turn.\n");
    }

    format!(
        "Morning inbox for {day}: write the user's inbox on today's Daily page. It is item {block} at the top of today's page, written in your name, at revision 1.\n\n\
         What River Pilot knows this morning:\n{known}\n\
         Do this:\n\
         1. Look for more of what reached the user or waits on them, with the tools you have. Change nothing while you look. Use read_activity from {since} to now for recorded outcomes and merged pull requests, and each connector you have tools for: for example Linear issues assigned to the user or due soon, GitHub pull requests waiting on their review, Notion mentions, Basecamp assignments, and today's mail and calendar. Skip a connector that fails.\n\
         2. Put each thing that needs the user's decision or go-ahead on Needs you, and only there, with the board tool: op=add, kind=decision, url thread:<id> for the thread it is about (thread:{chief} when it is about none). Never repeat what already waits there. Withdraw (op=resolve) an item of yours from an earlier morning that no longer holds. Write each so the user can decide from it alone, in plain words with no file names, code or diffs:\n\
         - question: what to decide, in one short line.\n\
         - context: two or three plain sentences on what it is and why it matters, then one sentence on why you would choose what you recommend.\n\
         - options: one to three things you can do about it once they choose, each at most five words and starting with a verb, such as \"Merge it\". recommendation is the one you would choose.\n\
         - blocked_on: what waits until they decide, in one short sentence.\n\
         3. With the daily tool, add at most {steps} items under {block} for today's plan: what the user has to do themselves, such as a reply only they can write or a meeting to prepare for, most urgent first. No decisions. Each is one instruction of at most {words} words with a link to where they act: a thread link from above, a pull request, an issue, or a page. Keep an item from the last inbox only if it still holds. Give each a page with create_page: in two or three plain sentences, what it is about and what you could do to help.\n\
         4. Open the inbox item's own page with create_page, titled \"Inbox, {short}\", with the fuller picture in short Markdown sections: Running now, Finished, and one section for each connector that had something. Leave out an empty section.\n\
         5. Edit the inbox item's text to one line that says how many things are on the user's plan, such as \"3 things to do today\". Do not count what is on Needs you. When there are none, say so and check the item.\n\n\
         The user may write to you about one of these with the item quoted. Answer in two or three plain sentences: they read it in the item. When they would rather do something else with a decision of yours, update it (board op=update) with the same question and what they suggest as an option and the recommendation, and do nothing until they choose. Before you send anything to another person, show the user the exact words and wait for their yes. Once a decision is carried out, say what happened in one or two sentences and add it to today's page as a checked item.\n\n\
         Do not message the user about this: Needs you and Daily are where they read it. End with one short line saying the inbox is written.",
        chief = chief.id,
        steps = crate::daily::MAX_STEPS,
        words = crate::daily::MAX_STEP_WORDS,
    )
}

/// Appends a titled list, its first `LISTED` lines and a count of the rest.
fn section(out: &mut String, title: &str, lines: &[String]) {
    if lines.is_empty() {
        return;
    }
    let _ = writeln!(out, "{title} ({}):", lines.len());
    for line in lines.iter().take(LISTED) {
        let _ = writeln!(out, "{line}");
    }
    if lines.len() > LISTED {
        let _ = writeln!(out, "- and {} more", lines.len() - LISTED);
    }
}

/// One need as a line: its kind, title, thread, and what it waits on.
fn need_line(need: &Value) -> String {
    let text = |key: &str| need[key].as_str().unwrap_or_default().trim();
    let kind = match text("kind") {
        "pr_approval" => "Pull request to approve",
        "pr_failed" => "Pull request with failing checks",
        "pr_blocked" => "Blocked pull request",
        "pr_pending" => "Pull request waiting",
        "question" => "Question",
        "approval" => "Command to allow",
        _ => "Decision",
    };
    let mut line = format!(
        "- {kind}: {} (from {})",
        one_line(text("title")),
        mention(text("threadTitle"), text("threadId"))
    );
    if text("kind").starts_with("pr_") && text("url").starts_with("https://") {
        let _ = write!(line, " {}", text("url"));
    }
    if !text("blockedOn").is_empty() {
        let _ = write!(line, "; waits on: {}", one_line(text("blockedOn")));
    }
    line
}

/// A thread as the link Daily shows as its chip.
pub(crate) fn link(thread: &Thread) -> String {
    mention(&thread.title, &thread.id)
}

fn mention(title: &str, id: &str) -> String {
    let title: String = title
        .chars()
        .map(|c| {
            if matches!(c, '[' | ']' | '\\') {
                ' '
            } else {
                c
            }
        })
        .collect();
    let title = one_line(&title);
    let title = if title.is_empty() { id } else { &title };
    format!("[@{title}](thread:{id})")
}

/// Text on one line, clipped.
fn one_line(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match line.char_indices().nth(160) {
        Some((cut, _)) => format!("{}…", &line[..cut]),
        None => line,
    }
}

/// A stored UTC time as local words, such as "Sun Dec 20, 07:12".
fn local_words(at: &str) -> String {
    DateTime::parse_from_rfc3339(at).map_or_else(
        |_| at.to_owned(),
        |at| {
            at.with_timezone(&Local)
                .format("%a %b %-d, %H:%M")
                .to_string()
        },
    )
}
