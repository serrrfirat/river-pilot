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
    link::wire::THREAD_CARRY,
    model::{Placement, SetupState, Thread},
};

fn able() -> Vec<&'static str> {
    [HANDOFF.as_slice(), &[THREAD_CARRY]].concat()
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
    let roots = (tempfile::tempdir()?, tempfile::tempdir()?);
    let (a, b) = (core(roots.0.path())?, core(roots.1.path())?);
    let answer = if takes {
        Answer::Runs(b.downgrade())
    } else {
        Answer::Refuses
    };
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

/// `source_on` with nothing queued, since a thread with messages waiting stays.
fn quiet_source(a: &Core, repos: &Repos) -> Result<String> {
    a.state.store.lock().conn.execute("DELETE FROM prs", [])?;
    let id = source_on(a, repos, "feature")?;
    a.state
        .store
        .lock()
        .conn
        .execute("DELETE FROM queued_messages", [])?;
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
