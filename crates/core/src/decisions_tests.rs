use anyhow::Result;
use serde_json::{Value, json};

use crate::{
    decisions::FindDecisions, model::Item, needs_human::DeclaredNeed, store::Store,
    store_tests::create,
};

fn find(store: &Store, threads: Option<&[&str]>, query: Option<&str>) -> Result<Vec<Value>> {
    let found = store.decisions(&FindDecisions {
        threads: threads.map(|ids| ids.iter().map(|id| (*id).to_owned()).collect()),
        query: query.map(str::to_owned),
        ..FindDecisions::default()
    })?;
    Ok(found["decisions"].as_array().cloned().unwrap_or_default())
}

fn titles(decisions: &[Value]) -> Vec<&str> {
    decisions
        .iter()
        .map(|decision| decision["title"].as_str().unwrap_or_default())
        .collect()
}

#[test]
fn an_agents_decision_is_kept_with_its_reason_and_listed_newest_first() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let worker = create(&mut store, root.path())?;
    let other = create(&mut store, root.path())?;
    let kept = store.record_decision(
        &worker,
        &json!({
            "title": " Kept the fix in core, not in the daemon ",
            "why": "The fence lives in core. A change in the daemon would need every computer updated at once.",
            "under": "Your orders let agents act for you.",
            "refs": ["8a4f21c", "https://github.com/acme/app/pull/412", " "],
        }),
    )?;
    assert_eq!(kept["title"], "Kept the fix in core, not in the daemon");
    assert_eq!(
        kept["refs"],
        json!(["8a4f21c", "https://github.com/acme/app/pull/412"])
    );
    assert!(kept["at"].as_str().is_some());
    store.record_decision(
        &worker,
        &json!({"title": "Ruled out running the specs in parallel", "why": "Two specs share the session fence."}),
    )?;
    store.record_decision(
        &other,
        &json!({"title": "Split the pricing page into three workers", "why": "They touch different files."}),
    )?;

    let all = find(&store, None, None)?;
    assert_eq!(
        titles(&all),
        [
            "Split the pricing page into three workers",
            "Ruled out running the specs in parallel",
            "Kept the fix in core, not in the daemon",
        ]
    );
    let core = &all[2];
    assert_eq!(core["by"], "agent");
    assert_eq!(core["threadId"], worker.as_str());
    assert_eq!(core["threadTitle"], "Test");
    assert_eq!(core["under"], "Your orders let agents act for you.");
    assert!(core.get("undo").is_none());

    let worker_only = find(&store, Some(&[worker.as_str()]), None)?;
    assert_eq!(worker_only.len(), 2);
    assert!(worker_only.iter().all(|d| d["threadId"] == worker.as_str()));

    // A decision the Chief of Staff makes for a project shows in that project's list.
    let chief = create(&mut store, root.path())?;
    assert!(
        store
            .record_decision(
                &chief,
                &json!({"title": "Gave it a captain", "why": "Four threads.", "about": ["no-such-thread"]}),
            )
            .is_err()
    );
    let captain = store.record_decision(
        &chief,
        &json!({"title": "Gave it a captain", "why": "Four threads.", "about": [worker, worker, chief]}),
    )?;
    assert_eq!(captain["about"], json!([worker]));
    let project = find(&store, Some(&[worker.as_str()]), None)?;
    assert_eq!(project[0]["title"], "Gave it a captain");
    assert_eq!(project[0]["threadId"], chief.as_str());
    assert!(
        find(&store, Some(&[other.as_str()]), None)?
            .iter()
            .all(|d| d["title"] != "Gave it a captain")
    );

    let one = store.decisions(&FindDecisions {
        ids: Some(vec![kept["id"].as_str().unwrap().to_owned()]),
        ..FindDecisions::default()
    })?;
    assert_eq!(
        titles(one["decisions"].as_array().unwrap()),
        ["Kept the fix in core, not in the daemon"]
    );
    Ok(())
}

#[test]
fn a_decision_needs_a_title_and_a_reason_and_undoes_only_its_own_threads() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let worker = create(&mut store, root.path())?;
    let other = create(&mut store, root.path())?;
    for bad in [
        json!({"title": "  ", "why": "Because."}),
        json!({"title": "Held off", "why": ""}),
        json!({"title": "x".repeat(201), "why": "Because."}),
        json!({"why": "Because."}),
    ] {
        assert!(store.record_decision(&worker, &bad).is_err(), "{bad}");
    }
    let allowed = store.record_decision(
        &worker,
        &json!({
            "title": "Let the spec runner run its commands without asking",
            "why": "It asked before every run.",
            "undo": "It asks before each command again.",
            "by_user": true,
        }),
    )?;
    let id = allowed["id"].as_str().unwrap();
    assert!(
        store
            .record_decision(
                &other,
                &json!({"title": "Undid it", "why": "Asked to.", "undoes": id})
            )
            .is_err(),
        "another thread may not undo it"
    );
    assert!(
        store
            .record_decision(
                &worker,
                &json!({"title": "Undid it", "why": "Asked to.", "undoes": "no-such-decision"})
            )
            .is_err()
    );
    let undid = store.record_decision(
        &worker,
        &json!({"title": "Asks before each command again", "why": "You asked to undo it.", "undoes": id}),
    )?;

    let all = find(&store, None, None)?;
    let earlier = all.iter().find(|d| d["id"] == id).unwrap();
    assert_eq!(earlier["by"], "you", "kept for the user");
    assert_eq!(earlier["undo"], "It asks before each command again.");
    assert_eq!(earlier["undoneBy"], undid["id"]);
    assert!(earlier["undoneAt"].as_str().is_some());
    Ok(())
}

#[test]
fn the_users_answers_on_needs_you_cards_are_their_decisions() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let owner = create(&mut store, root.path())?;
    let card = |title: &str| -> DeclaredNeed {
        serde_json::from_value(json!({
            "kind": "decision",
            "url": format!("thread:{owner}"),
            "title": title,
            "question": title,
            "blocked_on": "Choose an option",
            "options": ["Option A", "Option B"],
        }))
        .unwrap()
    };
    store.declare_needs(
        &owner,
        Some("n1"),
        &[card("Pick rollout strategy"), card("Skip this one")],
    )?;
    let open = store.needs_human(Some(&owner))?;
    for (title, answer) in [
        (
            "Pick rollout strategy",
            json!({"selected": ["Option A"], "text": "Ship after soak"}),
        ),
        (
            "Skip this one",
            json!({"selected": [], "text": "", "skipped": true}),
        ),
    ] {
        let need = open.iter().find(|n| n.title == title).unwrap();
        let item: Item = serde_json::from_value(need.question.clone().unwrap())?;
        let question = item.request.unwrap().questions[0].id.clone();
        store.answer_question(
            &owner,
            &item.id,
            std::collections::BTreeMap::from([(question, serde_json::from_value(answer)?)]),
        )?;
    }
    store.reconcile_needs()?;
    store.record_decision(
        &owner,
        &json!({"title": "Kept the rollout behind a flag", "why": "So it can be turned off."}),
    )?;

    let all = find(&store, Some(&[owner.as_str()]), None)?;
    assert_eq!(
        titles(&all),
        ["Kept the rollout behind a flag", "Pick rollout strategy"],
        "a skipped card decided nothing"
    );
    let yours = &all[1];
    assert_eq!(yours["by"], "you");
    assert_eq!(yours["where"], "needs");
    assert_eq!(yours["result"], "Option A");
    assert_eq!(yours["why"], "Ship after soak");
    assert!(yours["id"].as_str().unwrap().starts_with("need:"));
    let by_id = store.decisions(&FindDecisions {
        ids: Some(vec![yours["id"].as_str().unwrap().to_owned()]),
        ..FindDecisions::default()
    })?;
    assert_eq!(by_id["decisions"].as_array().unwrap().len(), 1);
    Ok(())
}

#[test]
fn a_question_finds_the_decision_it_names() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let worker = create(&mut store, root.path())?;
    for (title, why) in [
        (
            "Kept the fix in core, not in the daemon",
            "The fence lives in core.",
        ),
        (
            "Ruled out running the specs in parallel",
            "Two specs share the session fence, so the plan splits them into shards.",
        ),
        (
            "Sent the fence fix back with one blocker",
            "The fence was released after the restart notice.",
        ),
    ] {
        store.record_decision(&worker, &json!({"title": title, "why": why}))?;
    }
    let found = find(
        &store,
        None,
        Some("Why did we rule out running the specs in parallel?"),
    )?;
    assert_eq!(found[0]["title"], "Ruled out running the specs in parallel");
    let shards = find(&store, None, Some("sharding"))?;
    assert_eq!(titles(&shards), ["Ruled out running the specs in parallel"]);
    assert!(find(&store, None, Some("why did we pick the database?"))?.is_empty());
    // Words that name no decision leave the newest ones.
    assert_eq!(find(&store, None, Some("why did we decide?"))?.len(), 3);
    Ok(())
}
