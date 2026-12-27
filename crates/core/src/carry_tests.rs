use std::path::Path;

use anyhow::Result;
use serde_json::{Value, json};

use crate::{
    action::{Action, Actor, dispatch},
    app::Core,
    handoff_tests::{
        Answer, HANDOFF, Repos, core, git, host, knows_checkout, link, link_as, owned, repos,
        source_on, texts,
    },
    link::wire::{THREAD_CARRY, THREAD_MOVE},
    model::{Placement, SetupState, Thread},
};

fn able() -> Vec<&'static str> {
    [HANDOFF.as_slice(), &[THREAD_CARRY, THREAD_MOVE]].concat()
}

/// Two linked daemons; `a` has a thread on `repos`' worktree.
struct Pair {
    _roots: (tempfile::TempDir, tempfile::TempDir),
    a: Core,
    b: Core,
    id: String,
}

fn pair(repos: &Repos) -> Result<Pair> {
    pair_answering(repos, able(), true)
}

fn pair_answering(repos: &Repos, capabilities: Vec<&'static str>, takes: bool) -> Result<Pair> {
    pair_with(repos, capabilities, |b| {
        if takes {
            Answer::Runs(b.downgrade())
        } else {
            Answer::Refuses
        }
    })
}

fn pair_with(
    repos: &Repos,
    capabilities: Vec<&'static str>,
    answer: impl FnOnce(&Core) -> Answer,
) -> Result<Pair> {
    let roots = (tempfile::tempdir()?, tempfile::tempdir()?);
    let (a, b) = (core(roots.0.path())?, core(roots.1.path())?);
    let answer = answer(&b);
    link(&a, &b, "b", answer, capabilities);
    let id = quiet_source(&a, repos)?;
    Ok(Pair {
        _roots: roots,
        a,
        b,
        id,
    })
}

async fn carry(from: &Core, id: &str, to: &Core) -> Result<Value> {
    dispatch(
        from,
        Actor::User,
        Action::ForkToHost {
            id: id.into(),
            item: None,
            host: host(to),
            carry: true,
        },
    )
    .await
}

async fn landed(core: &Core, carried: &Value) -> Result<Thread> {
    crate::action::await_setup(core, carried["id"].as_str().unwrap()).await
}

fn thread(core: &Core, id: &str) -> Result<Thread> {
    core.state.store.lock().thread(id)
}

/// Unfinished work of every kind: edited, deleted, added, new, and a key.
fn unfinished(worktree: &Path) -> Result<()> {
    fs_err::write(worktree.join("WORK"), "half done")?;
    fs_err::remove_file(worktree.join("README"))?;
    fs_err::create_dir_all(worktree.join("new dir"))?;
    fs_err::write(worktree.join("new dir/[odd] naïve.txt"), "new")?;
    fs_err::write(worktree.join("staged"), "staged")?;
    git(worktree, &["add", "staged"])?;
    fs_err::write(worktree.join(".env"), "TOKEN=canary")?;
    fs_err::write(worktree.join(".env.example"), "TOKEN=")?;
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_carried_thread_goes_on_there_with_its_unfinished_work_and_closes_here() -> Result<()> {
    let repos = repos("feature", false)?;
    let Pair { _roots, a, b, id } = pair(&repos)?;
    knows_checkout(&b, &repos)?;
    unfinished(&repos.a_worktree)?;
    let before = git(&repos.a_worktree, &["status", "--porcelain"])?;

    let preview = crate::carry::preview(&a, &id).await?;
    let carried = carry(&a, &id, &b).await?;

    assert_eq!(preview["changed"], 5, "{preview}");
    assert_eq!(preview["unpushed"], 1, "{preview}");
    assert_eq!(preview["left"], json!([".env"]), "{preview}");
    let there = landed(&b, &carried).await?;
    assert_eq!(there.title, "Source", "it goes on under its own name");
    assert_eq!(texts(&b, &there.id)?, texts(&a, &id)?);
    let from = there.forked_from.as_ref().unwrap();
    assert!(from.moved && from.thread_id == id);
    let cwd = Path::new(&there.cwd);
    assert!(cwd.starts_with(repos.b_checkout.parent().unwrap()));
    assert_eq!(git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"])?, "feature");
    assert_eq!(
        git(cwd, &["rev-parse", "HEAD"])?,
        git(&repos.a_worktree, &["rev-parse", "HEAD"])?,
        "the unpushed commit went, and nothing was committed on top"
    );
    assert_eq!(fs_err::read_to_string(cwd.join("WORK"))?, "half done");
    assert!(!cwd.join("README").exists(), "a deletion goes along");
    assert_eq!(
        fs_err::read_to_string(cwd.join("new dir/[odd] naïve.txt"))?,
        "new"
    );
    assert!(cwd.join("staged").exists() && cwd.join(".env.example").exists());
    assert!(!cwd.join(".env").exists(), "a key stays");
    assert_eq!(
        thread(&a, &id)?.placement,
        Placement::Retired,
        "the one here closes"
    );
    assert_eq!(
        git(&repos.a_worktree, &["status", "--porcelain"])?,
        before,
        "the folder here is as it was"
    );
    assert_eq!(
        git(
            &repos.a_checkout,
            &["for-each-ref", "refs/river-pilot/carry"]
        )?,
        ""
    );
    let left = fs_err::read_dir(&b.state.root)?
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".bundle"))
        .count();
    assert_eq!(left, 0, "the bundle goes once it is unpacked");
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_carried_thread_gets_the_repository_when_the_other_computer_has_none() -> Result<()> {
    let repos = repos("feature", true)?;
    let Pair { _roots, a, b, id } = pair(&repos)?;
    fs_err::write(repos.a_worktree.join("WORK"), "half done")?;

    let there = landed(&b, &carry(&a, &id, &b).await?).await?;

    let cwd = Path::new(&there.cwd);
    assert!(
        cwd.starts_with(b.state.root.join("Projects")),
        "{}",
        there.cwd
    );
    assert_eq!(fs_err::read_to_string(cwd.join("WORK"))?, "half done");
    assert_eq!(
        git(cwd, &["rev-parse", "--abbrev-ref", "feature@{upstream}"])?,
        "origin/feature",
        "a pushed branch goes on being that branch"
    );
    // A second thread of the repository uses the clone the first one made.
    let second = quiet_source(&a, &repos)?;
    let again = landed(&b, &carry(&a, &second, &b).await?).await?;
    assert_eq!(
        git(Path::new(&again.cwd), &["rev-parse", "--git-common-dir"])?,
        git(cwd, &["rev-parse", "--git-common-dir"])?
    );
    Ok(())
}

/// `source_on` with nothing queued, so nothing starts in it once it landed.
fn quiet_source(a: &Core, repos: &Repos) -> Result<String> {
    let id = source_on(a, repos, "feature")?;
    a.state
        .store
        .lock()
        .conn
        .execute_batch("DELETE FROM queued_messages; DELETE FROM prs")?;
    Ok(id)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_carried_thread_comes_back_with_what_was_done_there() -> Result<()> {
    let repos = repos("feature", false)?;
    let Pair { _roots, a, b, id } = pair(&repos)?;
    // Only `a` dials: the way back is asked over the same link.
    link_as(&b, &a, "a", Answer::Runs(a.downgrade()), able(), false);
    let there = landed(&b, &carry(&a, &id, &b).await?).await?;
    let cwd = Path::new(&there.cwd);
    fs_err::write(cwd.join("CLOUD"), "committed there")?;
    git(cwd, &["add", "."])?;
    git(cwd, &["commit", "-m", "cloud"])?;
    fs_err::write(cwd.join("LATER"), "not committed")?;

    // As `a`'s window asks it: passed on to the thread's owner over the link.
    let back = crate::session::handle_in(
        &b,
        Actor::Peer(host(&a)),
        crate::session::Request::Act {
            action: Action::ForkToHost {
                id: there.id.clone(),
                item: None,
                host: host(&a),
                carry: true,
            },
        },
        None,
    )
    .await?;
    let back = landed(&a, &back).await?;

    assert!(owned(&a)?.contains(&back.id));
    assert_eq!(back.title, "Source");
    let home = Path::new(&back.cwd);
    assert_eq!(
        git(home, &["rev-parse", "HEAD"])?,
        git(cwd, &["rev-parse", "HEAD"])?
    );
    assert_eq!(git(home, &["status", "--porcelain"])?, "?? LATER");
    assert_eq!(thread(&b, &there.id)?.placement, Placement::Retired);
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn work_on_the_default_branch_goes_on_under_a_branch_of_its_own() -> Result<()> {
    let repos = repos("feature", false)?;
    let Pair { _roots, a, b, id } = pair(&repos)?;
    knows_checkout(&b, &repos)?;
    a.state.store.lock().conn.execute(
        "UPDATE threads SET body=json_set(body,'$.cwd',?2) WHERE id=?1",
        [&id, &repos.a_checkout.to_string_lossy().into_owned()],
    )?;
    fs_err::write(repos.a_checkout.join("README"), "edited")?;

    let there = landed(&b, &carry(&a, &id, &b).await?).await?;

    let cwd = Path::new(&there.cwd);
    assert_ne!(git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"])?, "main");
    assert_eq!(fs_err::read_to_string(cwd.join("README"))?, "edited");
    assert!(git(cwd, &["rev-parse", "--abbrev-ref", "@{upstream}"]).is_err());
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_that_cannot_go_stays_open_and_says_why() -> Result<()> {
    let repos = repos("feature", false)?;
    let stays = |pair: &Pair| -> Result<()> {
        assert_eq!(thread(&pair.a, &pair.id)?.placement, Placement::Active);
        assert!(owned(&pair.b)?.is_empty());
        Ok(())
    };

    let old = pair_answering(&repos, HANDOFF.to_vec(), true)?;
    let error = carry(&old.a, &old.id, &old.b).await.unwrap_err();
    assert!(
        format!("{error:#}").contains("Update River Pilot on b"),
        "{error:#}"
    );
    stays(&old)?;

    let full = pair_answering(&repos, able(), false)?;
    let error = carry(&full.a, &full.id, &full.b).await.unwrap_err();
    assert!(
        format!("{error:#}").contains("the disk is full"),
        "{error:#}"
    );
    stays(&full)?;

    let able = pair(&repos)?;
    git(&repos.a_checkout, &["remote", "remove", "origin"])?;
    let preview = crate::carry::preview(&able.a, &able.id).await?;
    assert!(preview["refused"].is_string(), "{preview}");
    assert!(carry(&able.a, &able.id, &able.b).await.is_err());
    stays(&able)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_nothing_was_said_in_yet_starts_there() -> Result<()> {
    let repos = repos("feature", false)?;
    let Pair { _roots, a, b, .. } = pair(&repos)?;
    let id = uuid::Uuid::new_v4().to_string();
    let cwd = repos.a_worktree.to_string_lossy().into_owned();
    crate::workflow::execute(
        &a,
        &id,
        "create",
        json!({"title": "New thread", "untitled": true, "cwd": cwd}),
        false,
    )
    .await?;

    let there = landed(&b, &carry(&a, &id, &b).await?).await?;

    assert!(
        there.untitled && there.title == "New thread",
        "{}",
        there.title
    );
    assert!(Path::new(&there.cwd).join("WORK").exists());
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_clone_that_fails_leaves_a_setup_to_retry_with_the_work_kept() -> Result<()> {
    let repos = repos("feature", false)?;
    let Pair { _roots, a, b, id } = pair(&repos)?;
    // The other computer cannot write where the clone goes.
    fs_err::write(b.state.root.join("Projects"), "in the way")?;
    let carried = carry(&a, &id, &b).await?;
    let there = carried["id"].as_str().unwrap();
    assert!(landed(&b, &carried).await.is_err());
    assert_eq!(thread(&b, there)?.setup.unwrap().state, SetupState::Failed);

    fs_err::remove_file(b.state.root.join("Projects"))?;
    crate::workflow::execute(&b, there, "retry_setup", json!({}), false).await?;

    let there = landed(&b, &carried).await?;
    assert!(Path::new(&there.cwd).join("WORK").exists());
    Ok(())
}

fn edit(core: &Core, id: &str, change: impl FnOnce(&mut Thread)) -> Result<()> {
    let store = core.state.store.lock();
    let mut thread = store.thread(id)?;
    change(&mut thread);
    store.save_thread(&thread)
}

fn bodies(core: &Core, table: &str, id: &str) -> Result<Vec<Value>> {
    crate::store::rows(
        &core.state.store.lock().conn,
        &format!("SELECT body FROM {table} WHERE thread_id=?1"),
        [id],
    )
}

/// Has thread `id` work, in a turn, on something `parent` asked for.
fn working_for(core: &Core, id: &str, parent: &str) -> Result<()> {
    edit(core, id, |thread| {
        thread.parent = Some(parent.to_owned());
        thread.delegation = Some(crate::model::Delegation::Working);
    })?;
    let mut store = core.state.store.lock();
    store.enqueue_request(
        id,
        "Do the work".into(),
        Vec::new(),
        Vec::new(),
        crate::delegation::Caller::Thread {
            thread: parent.to_owned(),
        },
        None,
    )?;
    store
        .conn
        .execute("DELETE FROM queued_messages WHERE thread_id=?1", [id])?;
    store.conn.execute(
        "UPDATE requests SET body=json_set(body,'$.state','active') WHERE thread_id=?1",
        [id],
    )?;
    store.conn.execute(
        "UPDATE threads SET body=json_set(body,'$.status','running') WHERE id=?1",
        [id],
    )?;
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_worker_in_a_turn_goes_on_there_for_the_thread_that_asked() -> Result<()> {
    let repos = repos("feature", false)?;
    let Pair { _roots, a, b, id } = pair(&repos)?;
    link_as(&b, &a, "a", Answer::Runs(a.downgrade()), able(), false);
    knows_checkout(&b, &repos)?;
    let parent = crate::handoff_tests::blank(&a, "Captain")?;
    working_for(&a, &id, &parent)?;
    let asked = bodies(&a, "requests", &id)?;

    let carried = carry(&a, &id, &b).await?;

    let new = carried["id"].as_str().unwrap();
    let there = thread(&b, new)?;
    assert_eq!(there.parent.as_deref(), Some(parent.as_str()));
    let requests = bodies(&b, "requests", new)?;
    assert!(
        requests
            .iter()
            .any(|request| request["id"] == asked[0]["id"]
                && request["caller"] == asked[0]["caller"]
                && request["outcome"] != "moved"),
        "{requests:?}"
    );
    let told = [
        bodies(&b, "queued_messages", new)?,
        bodies(&b, "items", new)?,
    ]
    .concat();
    assert!(
        told.iter()
            .any(|item| item.to_string().contains("Go on where you left off")),
        "{told:?}"
    );
    let left = thread(&a, &id)?;
    assert_eq!(left.placement, Placement::Retired);
    assert!(left.parent.is_none() && bodies(&a, "requests", &id)?.is_empty());
    let heard: Vec<Value> = crate::store::rows(
        &a.state.store.lock().conn,
        "SELECT body FROM peer_inbox WHERE recipient=?1 AND json_extract(body,'$.from')=?2",
        [&parent, &id],
    )?;
    assert!(heard.is_empty(), "the move is no answer: {heard:?}");
    // The old id still reaches it.
    assert_eq!(a.state.store.lock().went_on(&id)?, new);
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_captain_takes_its_threads_along_and_the_ones_that_stay_work_on_for_it() -> Result<()> {
    let repos = repos("feature", false)?;
    let Pair { _roots, a, b, id } = pair(&repos)?;
    link_as(&b, &a, "a", Answer::Runs(a.downgrade()), able(), false);
    knows_checkout(&b, &repos)?;
    let (along, stays) = (quiet_source(&a, &repos)?, quiet_source(&a, &repos)?);
    edit(&a, &id, |thread| {
        thread.queue_paused = true;
        thread.persistent = Some(serde_json::from_value(json!({"tickSecs": 3600})).unwrap());
        thread.schedules = vec![
            serde_json::from_value(json!({
                "id": "daily", "title": "Daily", "prompt": "Look",
                "when": {"kind": "weekly", "days": [], "times": ["09:00"]},
                "timezone": "UTC", "nextAt": "2100-01-01T09:00:00Z",
                "createdAt": "2026-01-01T00:00:00Z",
            }))
            .unwrap(),
        ];
    })?;
    edit(&a, &along, |thread| {
        thread.parent = Some(id.clone());
        thread.queue_paused = true;
    })?;
    edit(&a, &stays, |thread| {
        thread.reports_to = Some(id.clone());
        thread.setup = Some(
            serde_json::from_value(json!({"state": "failed", "detail": "No folder"})).unwrap(),
        );
    })?;
    assert_eq!(crate::carry::preview(&a, &id).await?["workers"], 2);

    let carried = carry(&a, &id, &b).await?;

    let captain = landed(&b, &carried).await?;
    assert_eq!(captain.persistent.as_ref().unwrap().tick_secs, 3600);
    assert_eq!(captain.schedules.len(), 1);
    assert!(captain.queue_paused, "what the user paused stays paused");
    assert!(thread(&a, &id)?.schedules.is_empty(), "it runs once");
    let with = &carried["carried"]["along"];
    assert_eq!(with.as_array().unwrap().len(), 1, "{carried}");
    let worker = landed(&b, &with[0]).await?;
    assert_eq!(worker.parent.as_deref(), Some(captain.id.as_str()));
    assert_eq!(worker.cwd, captain.cwd, "they shared a folder and still do");
    assert_eq!(carried["carried"]["stayed"][0]["id"], stays, "{carried}");
    let stayed = thread(&a, &stays)?;
    assert_eq!(stayed.placement, Placement::Active);
    assert_eq!(stayed.reports_to.as_deref(), Some(captain.id.as_str()));
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_threads_records_and_waiting_messages_go_there_and_back() -> Result<()> {
    let repos = repos("feature", false)?;
    let Pair { _roots, a, b, .. } = pair(&repos)?;
    link_as(&b, &a, "a", Answer::Runs(a.downgrade()), able(), false);
    let id = source_on(&a, &repos, "feature")?;
    a.state
        .store
        .lock()
        .conn
        .execute("UPDATE prs SET body=json_set(body,'$.id',id)", [])?;
    edit(&a, &id, |thread| thread.queue_paused = true)?;

    let there = landed(&b, &carry(&a, &id, &b).await?).await?;

    let has = |core: &Core, id: &str| -> Result<(usize, usize)> {
        Ok((
            bodies(core, "queued_messages", id)?.len(),
            bodies(core, "prs", id)?.len(),
        ))
    };
    assert_eq!(has(&b, &there.id)?, (1, 1));
    assert_eq!(has(&a, &id)?, (0, 0), "they are the moved thread's now");
    let back = landed(&a, &carry(&b, &there.id, &a).await?).await?;
    assert_eq!(has(&a, &back.id)?, (1, 1));
    assert_eq!(has(&b, &there.id)?, (0, 0));
    assert_eq!(a.state.store.lock().went_on(&id)?, back.id);
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_acting_for_the_user_moves_threads_and_another_cannot() -> Result<()> {
    let repos = repos("feature", false)?;
    let Pair { _roots, a, b, id } = pair(&repos)?;
    link_as(&b, &a, "a", Answer::Runs(a.downgrade()), able(), false);
    let chief = crate::handoff_tests::blank(&a, "Chief")?;
    let ask = |input: Value| crate::warps::execute(&a, &chief, input);
    let to_cloud = json!({"op": "move", "thread": id, "host": "cloud"});
    let error = ask(to_cloud.clone()).await.unwrap_err();
    assert!(format!("{error:#}").contains("picked a cloud"), "{error:#}");
    a.state.config.lock().cloud.host = host(&b);
    let error = ask(to_cloud.clone()).await.unwrap_err();
    assert!(
        format!("{error:#}").contains("acts for the user"),
        "{error:#}"
    );
    edit(&a, &chief, |thread| thread.delegate = true)?;

    let moved = ask(to_cloud).await?;

    assert_eq!(moved["computer"], "b");
    let there = landed(&b, &moved["moved"][0]).await?;
    // The Chief may know it by the id it had here.
    let back = ask(json!({"op": "move", "thread": id})).await?;
    let back = landed(&a, &back["moved"][0]).await?;
    assert!(owned(&a)?.contains(&back.id));
    assert_eq!(thread(&b, &there.id)?.placement, Placement::Retired);
    assert!(
        ask(json!({"op": "move", "thread": chief, "host": "b"})).await?["stayed"][0]["why"]
            .is_string(),
        "it stays with the user"
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_whose_arrival_was_not_heard_of_closes_once_it_is() -> Result<()> {
    let repos = repos("feature", false)?;
    let Pair { _roots, a, b, id } = pair_with(&repos, able(), |b| Answer::Loses(b.downgrade()))?;
    link_as(&b, &a, "a", Answer::Runs(a.downgrade()), able(), false);

    assert!(carry(&a, &id, &b).await.is_err());
    assert_eq!(thread(&a, &id)?.placement, Placement::Active);
    crate::peers::deliver_outbox(&b, &host(&a)).await?;

    assert_eq!(thread(&a, &id)?.placement, Placement::Retired);
    assert_ne!(a.state.store.lock().went_on(&id)?, id);
    Ok(())
}
