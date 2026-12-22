//! Scheduled work: when each rule runs, that a due run starts once on the
//! thread's own host, and who may change which thread's schedules.

use std::{future::Future, pin::Pin, sync::Arc};

use anyhow::{Context, Result};
use jiff::{Timestamp, ToSpan, tz::TimeZone};
use serde_json::{Value, json};

use crate::{
    action::Actor,
    app::{Core, WeakCore},
    delegation::RequestState,
    model::{Placement, Thread},
    schedules::{Day, When, execute, run_due_at},
    session::{Request, handle_in},
    stop_all_tests::{core_with_model, create, hanging_model},
};

fn at(text: &str) -> Timestamp {
    text.parse().unwrap()
}

fn next(when: &When, zone: &str, after: &str) -> Option<String> {
    when.next(
        &TimeZone::get(zone).unwrap(),
        at("2026-12-22T10:00:00Z"),
        at(after),
    )
    .unwrap()
    .map(|at| at.to_string())
}

fn times(times: &[&str]) -> Vec<String> {
    times.iter().map(|time| (*time).to_owned()).collect()
}

#[test]
fn each_rule_runs_on_its_own_zones_clock() {
    let monday = When {
        times: times(&["09:00"]),
        days: vec![Day::Mon],
        ..When::default()
    };
    // A Tuesday, so the next Monday.
    let first = next(&monday, "Europe/Istanbul", "2026-12-22T10:00:00Z").unwrap();
    assert_eq!(first, "2026-12-28T06:00:00Z");
    assert_eq!(
        next(&monday, "Europe/Istanbul", &first).unwrap(),
        "2027-01-04T06:00:00Z",
        "never the same run again"
    );
    assert_eq!(monday.words(), "Every Monday at 09:00");

    let twice = When {
        times: times(&["09:00", "18:30"]),
        ..When::default()
    };
    assert_eq!(
        next(&twice, "UTC", "2026-12-22T10:00:00Z").unwrap(),
        "2026-12-22T18:30:00Z"
    );
    assert_eq!(twice.words(), "Every day at 09:00 and 18:30");

    let month_end = When {
        times: times(&["08:00"]),
        month_day: Some(31),
        ..When::default()
    };
    assert_eq!(
        next(&month_end, "UTC", "2027-02-01T00:00:00Z").unwrap(),
        "2027-02-28T08:00:00Z",
        "a shorter month runs on its last day"
    );

    let once = When {
        times: times(&["09:00"]),
        on: Some("2026-12-24".into()),
        ..When::default()
    };
    assert_eq!(
        next(&once, "UTC", "2026-12-22T10:00:00Z").unwrap(),
        "2026-12-24T09:00:00Z"
    );
    assert_eq!(next(&once, "UTC", "2026-12-24T09:00:00Z"), None);

    let often = When {
        every_minutes: Some(120),
        ..When::default()
    };
    // Counted from when it was set, so a late run does not shift the rest.
    assert_eq!(
        next(&often, "UTC", "2026-12-22T14:07:00Z").unwrap(),
        "2026-12-22T16:00:00Z"
    );
    assert_eq!(often.words(), "Every 2 hours");
}

#[test]
fn a_clock_change_moves_the_run_and_never_drops_or_doubles_it() {
    let daily = |time: &str| When {
        times: times(&[time]),
        ..When::default()
    };
    // Berlin springs forward on 2027-03-28: 09:00 is an hour earlier in UTC.
    assert_eq!(
        next(&daily("09:00"), "Europe/Berlin", "2027-03-27T12:00:00Z").unwrap(),
        "2027-03-28T07:00:00Z"
    );
    // 02:30 does not exist that night: it runs right after the gap.
    let skipped = next(&daily("02:30"), "Europe/Berlin", "2027-03-27T12:00:00Z").unwrap();
    assert_eq!(skipped, "2027-03-28T01:30:00Z");
    // 02:30 comes twice on 2027-10-31: it runs the first time only.
    let first = next(&daily("02:30"), "Europe/Berlin", "2027-10-30T12:00:00Z").unwrap();
    assert_eq!(first, "2027-10-31T00:30:00Z");
    assert_eq!(
        next(&daily("02:30"), "Europe/Berlin", &first).unwrap(),
        "2027-11-01T01:30:00Z"
    );
}

struct Bench {
    core: Core,
    _model: crate::stop_all_tests::ModelServer,
    _root: tempfile::TempDir,
}

impl Bench {
    fn new() -> Result<Self> {
        let root = tempfile::tempdir()?;
        let (model, _) = hanging_model()?;
        Ok(Self {
            core: core_with_model(root.path(), &model.url)?,
            _model: model,
            _root: root,
        })
    }

    fn thread(&self, id: &str) -> Thread {
        self.core.state.store.lock().thread(id).unwrap()
    }

    fn asked(&self, id: &str) -> usize {
        requests(&self.core, id)
    }

    async fn call(&self, id: &str, input: Value) -> Result<Value> {
        execute(&self.core, id, input, false, false).await
    }

    /// Brings the first schedule of thread `id` due at `due`.
    fn due(&self, id: &str, due: &str) -> Result<()> {
        let store = self.core.state.store.lock();
        let mut thread = store.thread(id)?;
        thread.schedules[0].next_at = due.into();
        thread.schedule_due = Some(due.into());
        store.save_thread(&thread)
    }
}

fn requests(core: &Core, id: &str) -> usize {
    let store = core.state.store.lock();
    [RequestState::Queued, RequestState::Active]
        .into_iter()
        .map(|state| store.requests(id, state).unwrap().len())
        .sum()
}

fn weekly(title: &str) -> Value {
    json!({"op": "add", "title": title, "prompt": "Check the open pull requests.",
           "time": ["09:00"], "days": ["mon"], "timezone": "Europe/Istanbul"})
}

#[tokio::test(flavor = "multi_thread")]
async fn a_due_run_starts_once_and_the_next_waits_for_it_to_end() -> Result<()> {
    let bench = Bench::new()?;
    let id = create(&mut bench.core.state.store.lock(), "Reviews")?;
    bench.call(&id, weekly("Open pull requests")).await?;
    let mut notes = weekly("Release notes");
    notes["days"] = json!(null);
    notes["on"] = json!("2099-01-05");
    bench.call(&id, notes).await?;
    assert_eq!(bench.thread(&id).schedules.len(), 2, "several per thread");

    let due = at("2026-12-28T06:00:00.000Z");
    bench.due(&id, "2026-12-28T06:00:00.000Z")?;
    run_due_at(&bench.core, due - 1.second())?;
    assert_eq!(bench.asked(&id), 0, "not early");

    run_due_at(&bench.core, due)?;
    run_due_at(&bench.core, due + 1.second())?;
    assert_eq!(bench.asked(&id), 1, "once");
    let thread = bench.thread(&id);
    assert_eq!(thread.schedules[0].next_at, "2027-01-04T06:00:00.000Z");
    assert!(thread.schedules[0].last_request.is_some());

    // The model never answers, so a week on the first run is still open.
    run_due_at(&bench.core, at("2027-01-04T06:00:05Z"))?;
    let thread = bench.thread(&id);
    assert_eq!(thread.schedules[0].next_at, "2027-01-11T06:00:00.000Z");
    let open = thread.schedules[0].last_request.clone();
    let store = bench.core.state.store.lock();
    let ids: Vec<String> = [RequestState::Queued, RequestState::Active]
        .into_iter()
        .flat_map(|state| store.requests(&id, state).unwrap())
        .map(|request| request.id)
        .collect();
    assert_eq!(
        ids.iter().filter(|own| Some(*own) == open.as_ref()).count(),
        1
    );
    drop(store);
    bench.core.state.agent.shutdown();
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_missed_while_the_computer_was_off_starts_once_and_says_so() -> Result<()> {
    let bench = Bench::new()?;
    let id = create(&mut bench.core.state.store.lock(), "Reviews")?;
    bench.call(&id, weekly("Open pull requests")).await?;
    bench.due(&id, "2026-12-28T06:00:00.000Z")?;
    // Off for three Mondays.
    run_due_at(&bench.core, at("2027-01-12T08:00:00Z"))?;
    assert_eq!(bench.asked(&id), 1);
    assert_eq!(
        bench.thread(&id).schedules[0].next_at,
        "2027-01-18T06:00:00.000Z"
    );
    let request = bench.thread(&id).schedules[0].last_request.clone().unwrap();
    let prompt = {
        let store = bench.core.state.store.lock();
        let queued: Option<String> = store
            .conn
            .query_row(
                "SELECT body FROM queued_messages WHERE id=?1 UNION SELECT body FROM items WHERE id=?1",
                [&request],
                |row| row.get(0),
            )
            .ok();
        queued.context("the run's message")?
    };
    assert!(
        prompt.contains("It was due Mon Dec 28, 09:00 and starts late."),
        "{prompt}"
    );
    assert!(prompt.contains("Check the open pull requests."), "{prompt}");
    bench.core.state.agent.shutdown();
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn paused_and_closed_threads_start_nothing_and_a_single_run_goes() -> Result<()> {
    let bench = Bench::new()?;
    let id = create(&mut bench.core.state.store.lock(), "Reviews")?;
    let added = bench.call(&id, weekly("Open pull requests")).await?;
    let schedule = added["id"].as_str().unwrap();
    bench
        .call(&id, json!({"op": "pause", "id": schedule}))
        .await?;
    assert_eq!(bench.thread(&id).schedule_due, None);
    bench
        .call(&id, json!({"op": "resume", "id": schedule}))
        .await?;
    assert!(bench.thread(&id).schedule_due.is_some());

    // Closed: the time passes, and reopening does not make it up.
    {
        let store = bench.core.state.store.lock();
        let mut thread = store.thread(&id)?;
        thread.placement = Placement::Retired;
        store.save_thread(&thread)?;
    }
    bench.due(&id, "2026-12-28T06:00:00.000Z")?;
    run_due_at(&bench.core, at("2026-12-28T06:00:00Z"))?;
    assert_eq!(bench.asked(&id), 0);
    assert_eq!(
        bench.thread(&id).schedules[0].next_at,
        "2027-01-04T06:00:00.000Z"
    );
    let listed = bench.call(&id, json!({"op": "list"})).await?;
    assert_eq!(listed["schedules"], json!([]), "nothing of it is scheduled");

    let other = create(&mut bench.core.state.store.lock(), "Launch")?;
    bench
        .call(
            &other,
            json!({"op": "add", "title": "Post it", "prompt": "Post the launch note.",
                   "time": ["09:00"], "on": "2099-01-05", "timezone": "UTC"}),
        )
        .await?;
    run_due_at(&bench.core, at("2099-01-05T09:00:00Z"))?;
    assert_eq!(bench.asked(&other), 1);
    assert!(bench.thread(&other).schedules.is_empty(), "it ran");
    bench.core.state.agent.shutdown();
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_call_changes_nothing() -> Result<()> {
    let bench = Bench::new()?;
    let id = create(&mut bench.core.state.store.lock(), "Reviews")?;
    for (change, why) in [
        (json!({"time": ["9am"]}), "24-hour"),
        (json!({"time": []}), "time of day"),
        (json!({"days": ["mon"], "month_day": 3}), "only one"),
        (json!({"every_minutes": 30}), "takes no time"),
        (json!({"timezone": "Mars/Base"}), "time zone"),
        (json!({"prompt": " "}), "prompt"),
        (json!({"days": null, "on": "2020-01-01"}), "passed"),
    ] {
        let mut input = weekly("Open pull requests");
        for (key, value) in change.as_object().unwrap() {
            input[key] = value.clone();
        }
        let refused = bench.call(&id, input).await.expect_err(why);
        assert!(format!("{refused:#}").contains(why), "{refused:#}");
    }
    let added = bench.call(&id, weekly("Open pull requests")).await?;
    let before = bench.thread(&id).schedules;
    bench
        .call(
            &id,
            json!({"op": "update", "id": added["id"], "title": "New", "time": ["25:00"]}),
        )
        .await
        .expect_err("no such time");
    assert_eq!(bench.thread(&id).schedules, before);
    Ok(())
}

/// `from`'s link to `to`, which answers it as it answers a linked daemon.
struct Wire {
    to: WeakCore,
    from: String,
    capabilities: Vec<String>,
    opened_by_peer: bool,
}

impl crate::peers::Session for Wire {
    fn request(
        &self,
        request: Request,
    ) -> Pin<Box<dyn Future<Output = Result<Value>> + Send + '_>> {
        Box::pin(async move {
            if let Some(needed) = request.requires()
                && !self.capabilities.iter().any(|own| own == needed)
            {
                anyhow::bail!("The daemon cannot run {needed}; update it");
            }
            let request: Request = serde_json::from_value(serde_json::to_value(&request)?)?;
            let to = self.to.upgrade().context("the linked daemon is gone")?;
            handle_in(&to, Actor::Peer(self.from.clone()), request, None).await
        })
    }

    fn connected(&self) -> bool {
        true
    }

    fn state(&self) -> Value {
        json!({"state": "connected", "daemon": {"capabilities": self.capabilities}})
    }

    fn opened_by_peer(&self) -> bool {
        self.opened_by_peer
    }
}

fn link(from: &Core, to: &Core, name: &str, opened: bool, capabilities: Vec<String>) -> Result<()> {
    from.state.peers.register(Arc::new(crate::peers::Peer::new(
        to.state.host.clone(),
        name.into(),
        Arc::new(Wire {
            to: to.downgrade(),
            from: from.state.host.clone(),
            capabilities,
            opened_by_peer: opened,
        }),
    )))
}

/// The Mac links to the server; each holds a copy of the other's thread.
fn linked(server_runs: Vec<String>) -> Result<(Bench, Bench, String, String)> {
    let (mac, server) = (Bench::new()?, Bench::new()?);
    let chief = create(&mut mac.core.state.store.lock(), "Chief of Staff")?;
    let worker = create(&mut server.core.state.store.lock(), "Nightly")?;
    {
        let mut store = mac.core.state.store.lock();
        store.set_delegate(&chief, true)?;
        store.replica_put_thread(&server.thread(&worker))?;
    }
    server
        .core
        .state
        .store
        .lock()
        .replica_put_thread(&mac.thread(&chief))?;
    link(&mac.core, &server.core, "hetzner", false, server_runs)?;
    link(
        &server.core,
        &mac.core,
        "mac",
        true,
        vec!["timezone:Europe/Istanbul".into()],
    )?;
    Ok((mac, server, chief, worker))
}

fn all() -> Vec<String> {
    crate::peers::DIAL_CAPABILITIES
        .iter()
        .map(|capability| (*capability).to_owned())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_chief_schedules_a_thread_on_a_server_and_the_server_runs_it() -> Result<()> {
    let (mac, server, chief, worker) = linked(all())?;
    let mut input = weekly("Nightly checks");
    input["thread"] = json!(worker);
    let added = execute(&mac.core, &chief, input, true, false).await?;
    assert_eq!(added["runs"], "Every Monday at 09:00");
    let held = server.thread(&worker).schedules;
    assert_eq!(held.len(), 1);
    assert_eq!(held[0].by.as_deref(), Some(chief.as_str()));

    // The Mac lists it from its copy of the row.
    mac.core
        .state
        .store
        .lock()
        .replica_put_thread(&server.thread(&worker))?;
    let listed = execute(&mac.core, &chief, json!({"op": "list"}), true, false).await?;
    assert_eq!(listed["schedules"][0]["computer"], "hetzner");
    assert_eq!(listed["schedules"][0]["title"], "Nightly checks");

    // Due on both, it starts only where the thread runs.
    server.due(&worker, "2026-12-28T06:00:00.000Z")?;
    mac.core
        .state
        .store
        .lock()
        .replica_put_thread(&server.thread(&worker))?;
    for host in [&mac, &server] {
        run_due_at(&host.core, at("2026-12-28T06:00:00Z"))?;
    }
    assert_eq!(server.asked(&worker), 1);
    assert_eq!(mac.asked(&worker), 0);

    // Said to the server's own thread, "at 9" is still 9 on the Mac.
    let mut bare = weekly("Morning");
    bare.as_object_mut().unwrap().remove("timezone");
    let own = execute(&server.core, &worker, bare, true, false).await?;
    assert_eq!(own["timezone"], "Europe/Istanbul");

    let removed = execute(
        &mac.core,
        &chief,
        json!({"op": "remove", "id": held[0].id, "thread": worker}),
        true,
        false,
    )
    .await?;
    assert_eq!(removed["removed"], true);
    assert_eq!(server.thread(&worker).schedules.len(), 1);
    server.core.state.agent.shutdown();
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn an_older_server_is_named_and_only_the_chief_reaches_other_threads() -> Result<()> {
    let older = all()
        .into_iter()
        .filter(|capability| capability != crate::link::SCHEDULES)
        .collect();
    let (mac, server, chief, worker) = linked(older)?;
    let mut input = weekly("Nightly checks");
    input["thread"] = json!(worker);
    let refused = execute(&mac.core, &chief, input.clone(), true, false)
        .await
        .expect_err("the older server cannot keep a schedule");
    assert!(format!("{refused:#}").contains("update"), "{refused:#}");
    assert!(server.thread(&worker).schedules.is_empty());

    let plain = create(&mut mac.core.state.store.lock(), "Plain")?;
    let refused = execute(&mac.core, &plain, input, true, false)
        .await
        .expect_err("it acts for no one");
    assert!(format!("{refused:#}").contains("acts for the user"));
    mac.call(&chief, weekly("The Chief's own")).await?;
    let listed = execute(&mac.core, &plain, json!({"op": "list"}), true, false).await?;
    assert_eq!(listed["schedules"], json!([]), "only its own");
    Ok(())
}

#[test]
fn the_due_query_searches_its_index() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = crate::store::Store::open(root.path())?;
    let plan: Vec<String> = store
        .conn
        .prepare(&format!(
            "EXPLAIN QUERY PLAN {}",
            crate::schedules::DUE_SCHEDULES
        ))?
        .query_map(["2026-12-22T10:00:00.000Z", "host"], |row| row.get(3))?
        .collect::<rusqlite::Result<_>>()?;
    assert!(
        plan.iter()
            .all(|step| step.contains("SEARCH") && step.contains("threads_schedule_due")),
        "{plan:?}"
    );
    Ok(())
}
