//! Regular updates (`Config::progress_updates`): while work moves and the
//! thread acting for the user (the app's Chief of Staff) has said nothing to
//! them for a while, River Pilot asks it for a short update. The thread hears
//! from its crew all the time, but its orders and its tick tell it to stay
//! quiet about routine progress, so left alone it can work for hours without
//! a word. The host keeps the time because the thread can't: it has no clock
//! between model calls, and forgets a cadence when its context compacts.
//!
//! An update is ordinary text in the conversation, so it alerts nobody. One
//! is asked for only when something happened since the last word, and less
//! and less often while the user doesn't write back.

use std::{fmt::Write as _, time::Duration};

use anyhow::Result;
use chrono::{DateTime, TimeDelta, Utc};
use rusqlite::Connection;
use serde_json::Value;

use crate::{
    app::Core,
    daily_inbox::{acting_thread, link},
    message::Notice,
    model::{Placement, Status, Thread},
};

/// How every request for an update opens, which tells one from the other
/// reminders in the thread's history.
const OPENING: &str = "Update the user.";
/// Reports, or own steps, that make a stretch of work worth a word at once.
const REPORTS: usize = 3;
const STEPS: usize = 8;
/// How many times longer less than that waits: a report or two, or a crew
/// that runs and says nothing.
const TRICKLE: i32 = 4;
/// Most items read back for the last word to the user.
const LOOK_BACK: usize = 5_000;
/// Most threads the request names of each kind; the rest are counted.
const LISTED: usize = 6;

/// Asks for an update when one is due. Called from the scheduler's tick;
/// checks at most once a minute.
pub fn ask_if_due(core: &Core) -> Result<()> {
    static LAST: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
    {
        let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if last.is_some_and(|last| last.elapsed() < Duration::from_secs(60)) {
            return Ok(());
        }
        *last = Some(std::time::Instant::now());
    }
    ask_if_due_at(core, Utc::now())
}

/// `ask_if_due` at `now`, without its once-a-minute guard.
pub(crate) fn ask_if_due_at(core: &Core, now: DateTime<Utc>) -> Result<()> {
    let Some(ask) = due(core, now)? else {
        return Ok(());
    };
    let epochs = core.state.agent.epochs(&ask.thread);
    crate::queue::submit(
        core,
        &ask.thread,
        ask.prompt.clone(),
        Vec::new(),
        Vec::new(),
        // Joins a turn at work: that is when the silences are longest.
        crate::queue::Delivery::Steer,
        crate::queue::RequestOrigin::Scheduled {
            notice: Notice::Reminder { text: ask.prompt },
            request: Some(ask.request),
        },
        epochs,
    )?;
    Ok(())
}

/// A request for an update.
#[derive(Debug)]
pub(crate) struct Ask {
    pub thread: String,
    pub prompt: String,
    /// One per word last said: asked again only once this one is in the
    /// conversation, where it counts as the start of the next wait.
    pub request: String,
}

/// The ask due at `now`. None while updates are off, or the thread acting
/// for the user is stopped, held, waiting on the user, or on another host.
pub(crate) fn due(core: &Core, now: DateTime<Utc>) -> Result<Option<Ask>> {
    let minutes = core.state.config.lock().progress_updates.every_minutes;
    if minutes == 0 {
        return Ok(None);
    }
    let every = TimeDelta::minutes(i64::from(minutes));
    // Read on a reader, so a long history never holds the store's lock.
    let (chief, crew, since) = {
        let store = core.state.reader.lock();
        let threads = store.live_threads()?;
        let Some(chief) = acting_thread(&threads, &core.state.host).cloned() else {
            return Ok(None);
        };
        if !can_hear(&chief) || store.carried_external_team_caller(&chief.id)?.is_some() {
            return Ok(None);
        }
        let crew: Vec<Thread> = threads
            .into_iter()
            .filter(|thread| works_for(thread, &chief) && at_work(thread))
            .collect();
        let Some(since) = since_last_word(&store.conn, &chief.id)? else {
            return Ok(None);
        };
        let busy = at_work(&chief);
        let began = crew
            .iter()
            .filter_map(|thread| time(&thread.last_used_at))
            .min();
        // How often it was asked is read only once an ask could be due.
        if !since.due(now, every, busy, began)
            || !since.due(
                now,
                spaced(every, asked(&store.conn, &chief.id)?),
                busy,
                began,
            )
        {
            return Ok(None);
        }
        (chief, crew, since)
    };
    let names = {
        let store = core.state.reader.lock();
        let mut names: Vec<(String, usize)> = Vec::new();
        for (from, count) in since.by_thread() {
            // A thread since deleted has no page to link to.
            if let Some(thread) = store.find_thread(&from)? {
                names.push((link(&thread), count));
            }
        }
        names
    };
    Ok(Some(Ask {
        prompt: prompt(now, &since, &names, &crew),
        request: crate::store::derived_id(&format!(
            "river-pilot progress update\n{}\n{}",
            chief.id, since.last
        )),
        thread: chief.id,
    }))
}

/// Whether an ask would reach the thread now. One waiting on the user's
/// approval, failed, or stopped has said so already.
fn can_hear(chief: &Thread) -> bool {
    chief.placement == Placement::Active
        && matches!(
            chief.status,
            Status::Idle | Status::Running | Status::Delegating
        )
        && chief.hold.is_empty()
        && chief.setup.is_none()
        && !chief.queue_paused
        && !chief.memory_hold
        && !chief.stopped_by_user
        && !chief.stopped_by_all
}

/// A thread that answers to the Chief, whose own workers it speaks for.
fn works_for(thread: &Thread, chief: &Thread) -> bool {
    thread.id != chief.id
        && !thread.memory_agent
        && thread.placement != Placement::Retired
        && [&thread.reports_to, &thread.parent]
            .into_iter()
            .any(|to| to.as_deref() == Some(&chief.id))
}

/// A stored time.
fn time(at: &str) -> Option<DateTime<Utc>> {
    Some(DateTime::parse_from_rfc3339(at).ok()?.with_timezone(&Utc))
}

fn at_work(thread: &Thread) -> bool {
    matches!(thread.status, Status::Running | Status::Delegating)
}

/// The wait after `asked` updates the user has not written back to: as set
/// for the first four, then twice, four and eight times that, so a night
/// away leaves a handful of updates, not dozens.
fn spaced(every: TimeDelta, asked: u32) -> TimeDelta {
    every * (1 << (asked / 2).saturating_sub(1).min(3))
}

/// What happened on the thread since the user last heard from it, wrote to
/// it, or it was last asked for an update.
#[derive(Debug)]
pub(crate) struct Since {
    /// The item that ends the look back, and its time.
    last: String,
    at: DateTime<Utc>,
    /// Whether the thread wrote it, rather than the user or River Pilot.
    said: bool,
    /// Reports from other threads, oldest first: who sent each, and when.
    reports: Vec<(String, DateTime<Utc>)>,
    /// The thread's own steps, oldest first.
    steps: Vec<DateTime<Utc>>,
}

impl Since {
    /// Whether an update is due with `wait` between them. The wait runs from
    /// the first thing the user has not heard about, not from the last word:
    /// the first report after a quiet night is not late.
    /// `crew` is when the first of the threads at work for it began.
    fn due(
        &self,
        now: DateTime<Utc>,
        wait: TimeDelta,
        busy: bool,
        crew: Option<DateTime<Utc>>,
    ) -> bool {
        let steps = if busy { self.stretch(wait) } else { &[] };
        let reported = (self.reports.len() >= REPORTS)
            .then(|| self.reports.first().map(|(_, at)| *at))
            .flatten();
        let worked = (steps.len() >= STEPS)
            .then(|| steps.first().copied())
            .flatten();
        let start = match (reported, worked) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        if start.is_some_and(|start| now - start >= wait) {
            return true;
        }
        let trickle = [self.reports.first().map(|(_, at)| *at), crew]
            .into_iter()
            .flatten()
            .min();
        trickle.is_some_and(|start| now - start.max(self.at) >= wait * TRICKLE)
    }

    /// The steps of the work now under way: those before a pause longer than
    /// `wait` were an earlier wake's, such as a tick that found nothing.
    fn stretch(&self, wait: TimeDelta) -> &[DateTime<Utc>] {
        let start = self
            .steps
            .windows(2)
            .rposition(|pair| pair[1] - pair[0] > wait)
            .map_or(0, |before| before + 1);
        &self.steps[start..]
    }

    /// Who reported, and how often, most first.
    fn by_thread(&self) -> Vec<(String, usize)> {
        let mut counts: Vec<(String, usize)> = Vec::new();
        for (from, _) in &self.reports {
            match counts.iter_mut().find(|(id, _)| id == from) {
                Some((_, count)) => *count += 1,
                None => counts.push((from.clone(), 1)),
            }
        }
        counts.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
        counts
    }
}

/// Reads `id`'s items back to the last one that starts a wait. `None` for a
/// thread that has neither spoken nor been spoken to.
fn since_last_word(conn: &Connection, id: &str) -> Result<Option<Since>> {
    let mut statement =
        conn.prepare("SELECT id, body FROM items WHERE thread_id=?1 ORDER BY seq DESC LIMIT ?2")?;
    let mut rows = statement.query(rusqlite::params![id, LOOK_BACK as i64])?;
    let mut reports = Vec::new();
    let mut steps = Vec::new();
    let mut read = 0;
    let mut oldest = None;
    let mut end = None;
    while let Some(row) = rows.next()? {
        read += 1;
        let item_id: String = row.get(0)?;
        let item: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
        let Some(at) = item["at"].as_str().and_then(time) else {
            continue;
        };
        if starts_wait(&item) {
            end = Some((item_id, at, item["kind"] != "user"));
            break;
        }
        match item["kind"].as_str() {
            Some("tool") => steps.push(at),
            Some("peer") if is_report(&item) => {
                reports.push((item["from"].as_str().unwrap_or_default().to_owned(), at));
            }
            _ => {}
        }
        oldest = Some((item_id, at, false));
    }
    // A stretch longer than the look back starts where that ends.
    let Some((last, at, said)) = end.or(oldest.filter(|_| read == LOOK_BACK)) else {
        return Ok(None);
    };
    reports.reverse();
    steps.reverse();
    Ok(Some(Since {
        last,
        at,
        said,
        reports,
        steps,
    }))
}

/// Whether `item` is something said to or by the user in the thread, or an
/// ask for an update. What the thread says to other threads is not.
fn starts_wait(item: &Value) -> bool {
    match item["kind"].as_str() {
        Some("assistant") => {
            item["display"] != "background"
                && !item["to"].is_string()
                && !item["text"].as_str().unwrap_or_default().trim().is_empty()
        }
        Some("question") => true,
        Some("user") => is_human(item) || is_ask(item),
        _ => false,
    }
}

fn is_human(item: &Value) -> bool {
    !item["from"].is_string() && item["scheduled"] != true
}

fn is_ask(item: &Value) -> bool {
    item["message"]["notice"]["text"]
        .as_str()
        .is_some_and(|text| text.starts_with(OPENING))
}

/// Whether a peer event says something happened, rather than that a watched
/// thread came or went.
fn is_report(item: &Value) -> bool {
    let text = item["text"].as_str().unwrap_or_default().trim_end();
    item["peer"]["kind"] != "watch"
        || !(text.ends_with(" joined the warp.") || text.ends_with(" retired."))
}

/// How many updates were asked for since the user last wrote to the thread.
fn asked(conn: &Connection, id: &str) -> Result<u32> {
    let mut statement = conn.prepare(
        "SELECT body FROM items WHERE thread_id=?1 AND json_extract(body,'$.kind')='user' ORDER BY seq DESC LIMIT 200",
    )?;
    let mut rows = statement.query([id])?;
    let mut asked = 0;
    while let Some(row) = rows.next()? {
        let item: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
        if is_ask(&item) {
            asked += 1;
        } else if is_human(&item) {
            break;
        }
    }
    Ok(asked)
}

/// The request for an update: what moved, and what to write.
fn prompt(
    now: DateTime<Utc>,
    since: &Since,
    reported: &[(String, usize)],
    crew: &[Thread],
) -> String {
    let mut known = String::new();
    let lines: Vec<String> = reported
        .iter()
        .map(|(name, count)| match count {
            1 => name.clone(),
            count => format!("{name} ({count} times)"),
        })
        .collect();
    list(&mut known, "Reported to you", &lines);
    let lines: Vec<String> = crew.iter().map(link).collect();
    list(&mut known, "Working for you now", &lines);
    if !since.steps.is_empty() {
        let _ = writeln!(known, "- Your own work: {} steps", since.steps.len());
    }
    let last = if since.said {
        "You last said something to them"
    } else {
        "They last heard from you, wrote to you, or you were last asked for an update"
    };
    format!(
        "{OPENING} {last} {ago} ago, and work has gone on since. They have regular updates turned on: they want to follow along and step in early, not wait for the end.\n\n\
         Since then:\n{known}\n\
         Write the update now, as ordinary text in this conversation, then go on with what you were doing. Not with notify_user: an update alerts nobody. If something needs them, also put it on Needs you as usual.\n\
         - Two to four short sentences, or one line per project when several moved.\n\
         - What got done, what is being worked on now, what comes next, and when, if you can tell. Say plainly when something is stuck, slower than you said, or went wrong.\n\
         - Only what is new since your last message, and only what you know: look at a thread that has not reported before you say how it is doing.\n\
         - Plain words for someone who is not watching the threads: no file names, code, ids, or test names.\n\
         - When little changed, one sentence on what still runs and what it is waiting for.\n\n\
         An order that keeps routine progress in your scratchpad, or allows one digest a day, is about alerts and briefs. It does not cover these updates.",
        ago = span(now - since.at),
    )
}

fn list(out: &mut String, title: &str, lines: &[String]) {
    if lines.is_empty() {
        return;
    }
    let shown = lines
        .iter()
        .take(LISTED)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    let _ = write!(out, "- {title}: {shown}");
    if lines.len() > LISTED {
        let _ = write!(out, " and {} more", lines.len() - LISTED);
    }
    out.push('\n');
}

/// "25 minutes", "3 hours".
fn span(age: TimeDelta) -> String {
    match (age.num_minutes(), age.num_hours()) {
        (minutes, _) if minutes < 90 => format!("{} minutes", minutes.max(1)),
        (_, hours) => format!("{} hours", hours.max(2)),
    }
}
