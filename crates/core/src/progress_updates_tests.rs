//! Regular updates: when the thread acting for the user is asked for one,
//! what counts as having heard from it, and what the request says.

use std::{path::Path, sync::Arc};

use anyhow::Result;
use chrono::{DateTime, TimeDelta, TimeZone, Utc};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    config::Config,
    model::{Status, Workspace},
    progress_updates::{Ask, ask_if_due_at, due},
    stop_all_tests::locked_store,
    store::Store,
};

struct Silent;

impl Events for Silent {
    fn emit(&self, _: &str, _: Value) -> Result<()> {
        Ok(())
    }
}

/// A host with a Chief of Staff and one captain that reports to it.
struct Office {
    core: Core,
    chief: String,
    captain: String,
    items: std::cell::Cell<usize>,
}

impl Office {
    fn open(root: &Path) -> Result<Self> {
        let state = State::new(
            Install {
                root: root.to_path_buf(),
                resource_dir: root.to_path_buf(),
                system_config_dir: root.to_path_buf(),
                version: "test".into(),
            },
            locked_store(root)?,
            Config::default(),
            None,
        )?;
        let core = Core::new(Arc::new(state), Arc::new(Silent), Arc::new(NoopPlatform));
        let (chief, captain) = {
            let mut store = core.state.store.lock();
            let chief = thread(&mut store, "Chief of Staff")?;
            store.set_delegate(&chief, true)?;
            let captain = thread(&mut store, "Payments · Captain")?;
            let mut row = store.thread(&captain)?;
            row.reports_to = Some(chief.clone());
            store.save_thread(&row)?;
            (chief, captain)
        };
        Ok(Self {
            core,
            chief,
            captain,
            items: std::cell::Cell::new(0),
        })
    }

    /// Puts an item in the Chief's conversation at `minute`.
    fn item(&self, minute: i64, mut item: Value) -> Result<()> {
        let count = self.items.get() + 1;
        self.items.set(count);
        item["id"] = json!(format!("item-{count}"));
        item["threadId"] = json!(self.chief);
        item["state"] = json!("complete");
        item["at"] = json!(stamp(minute));
        let store = self.core.state.store.lock();
        store.conn.execute(
            "INSERT INTO items(thread_id,id,body,seq) VALUES(?1,?2,?3,(SELECT coalesce(max(seq),0)+1 FROM items))",
            rusqlite::params![self.chief, item["id"].as_str(), item.to_string()],
        )?;
        Ok(())
    }

    fn user(&self, minute: i64) -> Result<()> {
        self.item(minute, json!({"kind":"user","text":"How is it going?"}))
    }

    fn says(&self, minute: i64) -> Result<()> {
        self.item(
            minute,
            json!({"kind":"assistant","text":"The first refunds went through."}),
        )
    }

    fn report(&self, minute: i64) -> Result<()> {
        self.item(
            minute,
            json!({"kind":"peer","from":self.captain,"peer":{"kind":"message"},"text":"Tests pass."}),
        )
    }

    fn step(&self, minute: i64) -> Result<()> {
        self.item(
            minute,
            json!({"kind":"tool","text":"bash","tool":{"name":"bash"}}),
        )
    }

    /// The ask as the conversation holds it once delivered.
    fn asked(&self, minute: i64, ask: &Ask) -> Result<()> {
        self.item(
            minute,
            json!({"kind":"user","scheduled":true,"text":ask.prompt,
                "message":{"type":"notice","notice":{"kind":"reminder","text":ask.prompt}}}),
        )
    }

    fn status(&self, thread: &str, status: Status) -> Result<()> {
        let store = self.core.state.store.lock();
        let mut row = store.thread(thread)?;
        row.status = status;
        store.save_thread(&row)
    }

    fn due(&self, minute: i64) -> Result<Option<Ask>> {
        due(&self.core, at(minute))
    }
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

fn at(minute: i64) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2099, 1, 1, 0, 0, 0).unwrap() + TimeDelta::minutes(minute)
}

fn stamp(minute: i64) -> String {
    at(minute).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

#[tokio::test]
async fn reports_the_user_has_not_heard_about_ask_for_an_update() -> Result<()> {
    let root = tempfile::tempdir()?;
    let office = Office::open(root.path())?;
    assert!(office.due(500)?.is_none(), "nothing was ever said");
    office.user(0)?;
    office.says(1)?;
    assert!(office.due(500)?.is_none(), "nothing happened since");

    // The wait runs from the first report, not from the last word.
    for minute in [200, 201, 203] {
        office.report(minute)?;
    }
    assert!(office.due(214)?.is_none());
    let ask = office.due(215)?.expect("three reports, 15 minutes unsaid");
    assert_eq!(ask.thread, office.chief);
    assert!(ask.prompt.starts_with("Update the user. "));
    assert!(ask.prompt.contains("3 hours ago"));
    assert!(ask.prompt.contains(&format!(
        "Reported to you: [@Payments · Captain](thread:{}) (3 times)",
        office.captain
    )));

    // A word of its own starts over; talk with other threads does not.
    office.item(
        216,
        json!({"kind":"assistant","to":office.captain,"text":"Carry on."}),
    )?;
    office.item(216, json!({"kind":"assistant","text":"  "}))?;
    office.item(
        216,
        json!({"kind":"assistant","display":"background","text":"Noted."}),
    )?;
    assert!(office.due(217)?.is_some());
    office.says(218)?;
    assert!(office.due(400)?.is_none());
    Ok(())
}

#[tokio::test]
async fn a_trickle_waits_an_hour_and_threads_that_come_and_go_say_nothing() -> Result<()> {
    let root = tempfile::tempdir()?;
    let office = Office::open(root.path())?;
    office.says(0)?;
    for text in [
        "Watched thread \"Review\" joined the warp.",
        "Watched thread \"Review\" retired.",
    ] {
        for minute in 1..4 {
            office.item(
                minute,
                json!({"kind":"peer","from":office.captain,"peer":{"kind":"watch"},"text":text}),
            )?;
        }
    }
    assert!(office.due(300)?.is_none());
    office.report(105)?;
    assert!(office.due(164)?.is_none());
    assert!(office.due(165)?.is_some());
    Ok(())
}

#[tokio::test]
async fn a_crew_at_work_without_a_word_gets_asked_about_each_hour() -> Result<()> {
    let root = tempfile::tempdir()?;
    let office = Office::open(root.path())?;
    office.says(0)?;
    assert!(office.due(60)?.is_none());
    {
        let store = office.core.state.store.lock();
        let mut row = store.thread(&office.captain)?;
        row.status = Status::Running;
        row.last_used_at = stamp(100);
        store.save_thread(&row)?;
    }
    assert!(office.due(159)?.is_none(), "from when it began");
    let ask = office.due(160)?.expect("an hour with no news of it");
    assert!(ask.prompt.contains("Working for you now: [@Payments"));
    Ok(())
}

#[tokio::test]
async fn a_long_turn_of_its_own_is_worth_a_word_and_a_quiet_tick_is_not() -> Result<()> {
    let root = tempfile::tempdir()?;
    let office = Office::open(root.path())?;
    office.says(0)?;
    // Hourly ticks that look around and find nothing.
    for hour in 1..12 {
        office.step(hour * 60)?;
    }
    office.status(&office.chief, Status::Running)?;
    assert!(office.due(11 * 60)?.is_none());
    for minute in 0..15 {
        office.step(700 + minute)?;
    }
    assert!(office.due(714)?.is_none());
    assert!(office.due(715)?.is_some());
    // Once the turn is over, its steps alone are no news.
    office.status(&office.chief, Status::Idle)?;
    assert!(office.due(715)?.is_none());
    Ok(())
}

#[tokio::test]
async fn updates_space_out_while_the_user_does_not_write_back() -> Result<()> {
    let root = tempfile::tempdir()?;
    let office = Office::open(root.path())?;
    office.user(0)?;
    // Work that never stops, and a Chief that answers each ask.
    let mut asks = Vec::new();
    for minute in 1..(12 * 60) {
        office.report(minute)?;
        if let Some(ask) = office.due(minute)? {
            office.asked(minute, &ask)?;
            office.says(minute)?;
            asks.push(minute);
        }
    }
    let waits: Vec<i64> = std::iter::once(&0)
        .chain(&asks)
        .zip(&asks)
        .map(|(from, to)| to - from)
        .collect();
    assert_eq!(waits[..8], [16, 16, 16, 16, 31, 31, 61, 61]);
    assert!(waits[8..].iter().all(|wait| *wait == 121), "{waits:?}");

    // Back at the desk: often again.
    office.user(721)?;
    for minute in 722..726 {
        office.report(minute)?;
    }
    assert!(office.due(737)?.is_some());
    Ok(())
}

#[tokio::test]
async fn an_ask_the_thread_ignored_waits_for_more_news() -> Result<()> {
    let root = tempfile::tempdir()?;
    let office = Office::open(root.path())?;
    office.says(0)?;
    for minute in 1..4 {
        office.report(minute)?;
    }
    let first = office.due(16)?.expect("due");
    assert_eq!(first.request, office.due(17)?.expect("still due").request);
    office.asked(18, &first)?;
    assert!(office.due(300)?.is_none());
    for minute in 301..304 {
        office.report(minute)?;
    }
    let second = office.due(316)?.expect("due again");
    assert_ne!(first.request, second.request);
    Ok(())
}

#[tokio::test]
async fn a_thread_that_cannot_hear_or_was_told_never_is_not_asked() -> Result<()> {
    let root = tempfile::tempdir()?;
    let office = Office::open(root.path())?;
    office.says(0)?;
    for minute in 1..4 {
        office.report(minute)?;
    }
    for status in [Status::Waiting, Status::Failed, Status::Killed] {
        office.status(&office.chief, status)?;
        assert!(office.due(60)?.is_none(), "{status:?}");
    }
    office.status(&office.chief, Status::Idle)?;
    assert!(office.due(60)?.is_some());

    office
        .core
        .state
        .config
        .lock()
        .progress_updates
        .every_minutes = 0;
    assert!(office.due(60)?.is_none());
    office
        .core
        .state
        .config
        .lock()
        .progress_updates
        .every_minutes = 15;

    office.core.state.store.lock().pause_queue(&office.chief)?;
    assert!(office.due(60)?.is_none(), "stopped");
    Ok(())
}

#[tokio::test]
async fn one_silence_is_asked_about_once() -> Result<()> {
    let root = tempfile::tempdir()?;
    let office = Office::open(root.path())?;
    office.says(0)?;
    for minute in 1..4 {
        office.report(minute)?;
    }
    let request = office.due(20)?.expect("due").request;
    ask_if_due_at(&office.core, at(20))?;
    assert!(
        office
            .core
            .state
            .store
            .lock()
            .request_known(&office.chief, &request)?
    );
    ask_if_due_at(&office.core, at(21))?;
    let asked: i64 = office.core.state.store.lock().conn.query_row(
        "SELECT count(DISTINCT id) FROM (SELECT id FROM requests WHERE thread_id=?1 UNION ALL SELECT id FROM queued_messages WHERE thread_id=?1)",
        [&office.chief],
        |row| row.get(0),
    )?;
    assert_eq!(asked, 1);
    Ok(())
}

/// A Chief deep in a turn hears the ask at its next model call, not once the
/// turn ends.
#[tokio::test]
async fn an_ask_joins_the_turn_at_work() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (model, requests) = crate::stop_all_tests::hanging_model()?;
    let chief = {
        let mut store = Store::open(root.path())?;
        let chief = thread(&mut store, "Chief of Staff")?;
        store.set_delegate(&chief, true)?;
        chief
    };
    let core = crate::stop_all_tests::core_with_model(root.path(), &model.url)?;
    let send = serde_json::from_value(json!({
        "action":"send","id":chief,"prompt":"Ship the refunds","skills":[],"attachments":[],"delivery":"steer",
    }))?;
    crate::action::dispatch(&core, crate::action::Actor::User, send).await?;
    crate::stop_all_tests::until("the turn to start", || {
        Ok(requests.load(std::sync::atomic::Ordering::SeqCst) == 1
            && core.state.store.lock().thread(&chief)?.status == Status::Running)
    })
    .await?;
    let now = Utc::now();
    {
        let store = core.state.store.lock();
        for count in 0..3 {
            let id = format!("report-{count}");
            store.conn.execute(
                "INSERT INTO items(thread_id,id,body,seq) VALUES(?1,?2,?3,(SELECT max(seq)+1 FROM items))",
                rusqlite::params![chief, id, json!({
                    "id":id,"threadId":chief,"kind":"peer","from":"captain","peer":{"kind":"message"},
                    "state":"complete","text":"Tests pass.",
                    "at":(now + TimeDelta::seconds(count)).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
                }).to_string()],
            )?;
        }
    }
    ask_if_due_at(&core, now + TimeDelta::minutes(10))?;
    assert!(core.state.store.lock().queued(Some(&chief))?.is_empty());

    let later = now + TimeDelta::minutes(16);
    let request = due(&core, later)?.expect("due").request;
    ask_if_due_at(&core, later)?;
    crate::stop_all_tests::until("the running session to take the ask", || {
        let store = core.state.store.lock();
        let waits = store.queued(Some(&chief))?.iter().any(|message| {
            message.id == request && message.state != crate::queue::QueueState::Sending
        });
        Ok(store.request_known(&chief, &request)? && !waits)
    })
    .await?;
    assert_eq!(
        requests.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "it starts no turn of its own"
    );
    core.state.agent.shutdown();
    Ok(())
}
