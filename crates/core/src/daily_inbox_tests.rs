//! The morning inbox: where it sits, that it comes once a day, and what the
//! thread acting for the user is asked to write.

use std::{path::Path, sync::Arc};

use anyhow::Result;
use chrono::{Local, TimeZone};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    config::Config,
    daily::{DailyOp, INBOX_TEXT},
    daily_inbox::{Morning, acting_thread, inbox_if_due_at, prompt},
    model::{Placement, Status, Workspace},
    stop_all_tests::locked_store,
    store::Store,
};

const DAY1: &str = "2026-10-15";
const DAY2: &str = "2026-10-16";
const DAY3: &str = "2026-10-17";

struct Silent;

impl Events for Silent {
    fn emit(&self, _: &str, _: Value) -> Result<()> {
        Ok(())
    }
}

fn core(root: &Path, daily: bool) -> Result<Core> {
    let config = Config {
        daily,
        ..Config::default()
    };
    let state = State::new(
        Install {
            root: root.to_path_buf(),
            resource_dir: root.to_path_buf(),
            system_config_dir: root.to_path_buf(),
            version: "test".into(),
        },
        locked_store(root)?,
        config,
        None,
    )?;
    Ok(Core::new(
        Arc::new(state),
        Arc::new(Silent),
        Arc::new(NoopPlatform),
    ))
}

fn thread(store: &mut Store, title: &str) -> Result<String> {
    let id = Uuid::new_v4().to_string();
    store.create(
        &id,
        title,
        Workspace {
            cwd: "/work".to_owned(),
            repository: None,
            branch: None,
            head: None,
            dirty: false,
            observed_at: String::new(),
            remote: None,
        },
    )?;
    Ok(id)
}

fn apply(store: &mut Store, today: &str, actor: Option<&str>, value: Value) -> Result<Value> {
    store.apply_daily(today, actor, serde_json::from_value::<DailyOp>(value)?)
}

fn day(store: &mut Store, date: &str) -> Result<Vec<Value>> {
    Ok(
        apply(store, date, None, json!({"op":"read","date":date}))?["blocks"]
            .as_array()
            .unwrap()
            .clone(),
    )
}

fn top_texts(store: &mut Store, date: &str) -> Result<Vec<String>> {
    Ok(day(store, date)?
        .iter()
        .filter(|block| block["parent"].is_null())
        .map(|block| block["text"].as_str().unwrap().to_owned())
        .collect())
}

#[test]
fn the_inbox_tops_its_day_once_and_the_next_one_takes_up_what_it_left() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let chief = thread(&mut store, "Chief of Staff")?;
    apply(
        &mut store,
        DAY1,
        None,
        json!({"op":"insert","date":DAY1,"id":Uuid::new_v4().to_string(),"text":"Call the bank"}),
    )?;

    // What carried over lands first; the inbox goes above it.
    let opened = store
        .open_inbox(DAY2, &chief)?
        .expect("the day's first inbox");
    assert!(opened.last.is_none());
    assert_eq!(top_texts(&mut store, DAY2)?, [INBOX_TEXT, "Call the bank"]);
    let inbox = day(&mut store, DAY2)?[0].clone();
    assert_eq!(inbox["id"], opened.block);
    assert_eq!(inbox["inbox"], true);
    assert_eq!(inbox["author"], chief);
    assert_eq!(inbox["unread"], true, "new to the user");

    // Once a day.
    assert!(store.open_inbox(DAY2, &chief)?.is_none());
    let steps = apply(
        &mut store,
        DAY2,
        Some(&chief),
        json!({"op":"add","under":opened.block,"items":["Answer the plan question","Review the label PR"]}),
    )?;
    apply(
        &mut store,
        DAY2,
        None,
        json!({"op":"check","block":steps["added"][1]["id"],"checked":true}),
    )?;

    // The next morning's inbox hears what the last one left unticked, and
    // the last one stays on its day rather than carrying over.
    let next = store
        .open_inbox(DAY3, &chief)?
        .expect("the next day's inbox");
    let last = next.last.expect("the last inbox");
    assert_eq!(last.date, DAY2);
    assert_eq!(last.open, ["Answer the plan question"]);
    assert_eq!(last.at, opened.at);
    assert_eq!(top_texts(&mut store, DAY3)?, [INBOX_TEXT, "Call the bank"]);
    assert_eq!(
        apply(&mut store, DAY3, None, json!({"op":"read"}))?["unreadDates"],
        json!([DAY3]),
        "a morning the user missed leaves nothing unread behind the new one"
    );

    // A day whose inbox the user deleted gets no other.
    apply(
        &mut store,
        DAY3,
        None,
        json!({"op":"delete","block":next.block}),
    )?;
    assert!(store.open_inbox(DAY3, &chief)?.is_none());
    Ok(())
}

#[test]
fn the_inbox_goes_to_the_thread_acting_for_the_user_here() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let ordinary = thread(&mut store, "Fix the export")?;
    let acting = thread(&mut store, "Chief of Staff")?;
    let host = store.thread(&acting)?.host;
    assert!(acting_thread(&store.live_threads()?, &host).is_none());
    store.set_delegate(&acting, true)?;
    let threads = store.live_threads()?;
    assert_eq!(acting_thread(&threads, &host).unwrap().id, acting);
    assert!(
        acting_thread(&threads, "another-host").is_none(),
        "the host that owns it asks"
    );
    let mut retired = threads.clone();
    for thread in &mut retired {
        thread.placement = Placement::Retired;
    }
    assert!(acting_thread(&retired, &host).is_none());
    assert_ne!(ordinary, acting);
    Ok(())
}

#[test]
fn the_request_says_what_waits_runs_and_finished_with_links() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let chief = thread(&mut store, "Chief of Staff")?;
    let running = thread(&mut store, "Add a [third] station")?;
    let done = thread(&mut store, "Fix formatDuration rounding")?;
    let old = thread(&mut store, "Old work")?;
    let chief_thread = store.thread(&chief)?;
    let mut threads = store.live_threads()?;
    for thread in &mut threads {
        if thread.id == running {
            thread.status = Status::Running;
        }
        thread.last_used_at = if thread.id == old {
            "2026-10-14T08:00:00.000Z".into()
        } else {
            "2026-10-16T05:00:00.000Z".into()
        };
    }
    let now = Local.with_ymd_and_hms(2026, 10, 16, 7, 20, 0).unwrap();
    let opened = crate::daily::Inbox {
        block: "inbox-1".into(),
        at: "2026-10-16T07:20:00.000Z".into(),
        last: Some(crate::daily::LastInbox {
            date: DAY1.into(),
            at: "2026-10-15T07:05:00.000Z".into(),
            open: vec!["Reply to Ana about the labels".into()],
        }),
    };
    let needs = [
        json!({"kind":"question","title":"Which station first?","threadId":running,"threadTitle":"Add a [third] station","dismissed":false}),
        json!({"kind":"pr_approval","title":"Fix rounding","url":"https://github.com/acme/app/pull/41","threadId":done,"threadTitle":"Fix formatDuration rounding","dismissed":false}),
        json!({"kind":"decision","title":"Dismissed one","threadId":done,"threadTitle":"x","dismissed":true}),
    ];
    let text = prompt(&Morning {
        now,
        opened: &opened,
        chief: &chief_thread,
        threads: &threads,
        needs: &needs,
        notices: &["Sign in to Claude again".to_owned()],
    });
    assert!(text.starts_with("Morning inbox for Friday, October 16"));
    assert!(text.contains("item inbox-1 at the top"));
    assert!(text.contains(&format!(
        "- Question: Which station first? (from [@Add a third station](thread:{running}))"
    )));
    assert!(text.contains("https://github.com/acme/app/pull/41"));
    assert!(!text.contains("Dismissed one"));
    assert!(
        text.contains("River Pilot's own notices on Needs you (1):\n- Sign in to Claude again")
    );
    assert!(text.contains(&format!(
        "Running now (1):\n- [@Add a third station](thread:{running})"
    )));
    // Finished since the last inbox: not the running one, not the old one,
    // not the Chief itself.
    let finished = text
        .split("Threads that ended a turn since the last inbox")
        .nth(1)
        .unwrap()
        .split("\n\n")
        .next()
        .unwrap()
        .split("Still unticked")
        .next()
        .unwrap();
    assert!(finished.contains(&format!("thread:{done})")));
    assert!(!finished.contains(&old));
    assert!(!finished.contains(&running));
    assert!(!finished.contains(&chief));
    assert!(text.contains(
        "Still unticked on the last inbox (2026-10-15) (1):\n- Reply to Ana about the labels"
    ));
    assert!(text.contains("from 2026-10-15T07:05:00.000Z to now"));
    assert!(text.contains("at most 7 items under inbox-1"));
    // Decisions go to Needs you, never to Daily as well.
    assert!(text.contains("on Needs you, and only there, with the board tool"));
    assert!(text.contains(&format!("thread:{chief} when it is about none")));
    assert!(text.contains("Never repeat what already waits there"));
    Ok(())
}

#[tokio::test]
async fn each_morning_the_acting_thread_is_asked_once_from_seven() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = core(root.path(), true)?;
    let chief = {
        let mut store = core.state.store.lock();
        let chief = thread(&mut store, "Chief of Staff")?;
        store.set_delegate(&chief, true)?;
        // A held queue keeps the request queued, where the test reads it.
        store.pause_queue(&chief)?;
        chief
    };
    let asks = |core: &Core| -> Result<Vec<String>> {
        Ok(core
            .state
            .store
            .lock()
            .queued(Some(&chief))?
            .into_iter()
            .map(|queued| queued.prompt)
            .filter(|prompt| prompt.starts_with("Morning inbox for"))
            .collect())
    };
    let at = |hour, minute| Local.with_ymd_and_hms(2099, 1, 1, hour, minute, 0).unwrap();

    inbox_if_due_at(&core, at(6, 59))?;
    assert!(asks(&core)?.is_empty());
    assert!(!core.state.store.lock().has_inbox("2099-01-01")?);

    inbox_if_due_at(&core, at(7, 45))?;
    inbox_if_due_at(&core, at(9, 0))?;
    let asked = asks(&core)?;
    assert_eq!(asked.len(), 1, "one ask a day");
    assert!(asked[0].starts_with("Morning inbox for Thursday, January 1"));
    let inbox = core.state.store.lock().apply_daily(
        "2099-01-01",
        None,
        serde_json::from_value(json!({"op":"read"}))?,
    )?;
    let first = &inbox["blocks"][0];
    assert_eq!(first["inbox"], true);
    assert!(asked[0].contains(first["id"].as_str().unwrap()));

    // Daily off: no inbox.
    let off = tempfile::tempdir()?;
    let quiet = self::core(off.path(), false)?;
    {
        let mut store = quiet.state.store.lock();
        let chief = thread(&mut store, "Chief of Staff")?;
        store.set_delegate(&chief, true)?;
    }
    inbox_if_due_at(&quiet, at(9, 0))?;
    assert!(!quiet.state.store.lock().has_inbox("2099-01-01")?);
    Ok(())
}
