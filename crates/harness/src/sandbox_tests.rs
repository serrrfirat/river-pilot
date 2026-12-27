//! What the sandbox decides before one starts. What one holds back is tested
//! against real ones, in `river_pilot_core::sandbox`.

use super::*;

fn shared(home: &Path, hidden: &[&str]) -> Shared {
    Shared {
        home: home.to_path_buf(),
        hidden: hidden.iter().map(PathBuf::from).collect(),
        readable: Vec::new(),
        certificates: PathBuf::new(),
        git_config: PathBuf::new(),
        helper: PathBuf::new(),
    }
}

#[test]
fn a_folder_that_may_hold_a_key_is_no_thread_s() {
    let shared = shared(
        Path::new("/home/me"),
        &["/home/me/.local/share/pilot", "/srv/pilot/data"],
    );
    let worktrees = [PathBuf::from("/srv/pilot/data/worktrees")];
    let check = |folder: &str| shared.check_folder(Path::new(folder), &worktrees).is_ok();
    for folder in [
        "/home/me/Projects/app",
        "/home/me/app",
        "/srv/work/app",
        "/var/lib/work/app",
        "/srv/pilot/data/worktrees/app-1",
    ] {
        assert!(check(folder), "{folder}");
    }
    for folder in [
        "/",
        "/home",
        "/home/me",
        "/home/me/.ssh",
        "/home/me/.config/app",
        "/home/me/.local/share/pilot/threads",
        "/srv/pilot",
        "/srv/pilot/data",
        "/srv/pilot/data/worktrees",
        "/srv/pilot/data/api-keys",
        "/etc/app",
        "/root/app",
        "/var/lib",
        "/srv",
    ] {
        assert!(!check(folder), "{folder}");
    }
}

#[test]
fn a_git_file_can_t_claim_a_repository_that_doesn_t_know_it() {
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let (own, git) = (base.join("own"), base.join("own/.git"));
    std::fs::create_dir_all(git.join("worktrees/tree")).unwrap();
    std::fs::create_dir_all(own.join("deep/er")).unwrap();
    let whole = Git {
        common: git.clone(),
        dir: git.clone(),
    };
    assert_eq!(
        checkout_of(&own.join("deep/er")).unwrap(),
        (own, Some(whole))
    );

    let tree = base.join("tree");
    std::fs::create_dir(&tree).unwrap();
    let record = git.join("worktrees/tree");
    std::fs::write(tree.join(".git"), format!("gitdir: {}\n", record.display())).unwrap();
    std::fs::write(record.join("commondir"), "../..\n").unwrap();
    std::fs::write(
        record.join("gitdir"),
        format!("{}\n", tree.join(".git").display()),
    )
    .unwrap();
    let linked = Git {
        common: git.clone(),
        dir: record.clone(),
    };
    assert_eq!(checkout_of(&tree).unwrap(), (tree, Some(linked)));

    let thief = base.join("thief");
    std::fs::create_dir(&thief).unwrap();
    std::fs::write(
        thief.join(".git"),
        format!("gitdir: {}\n", record.display()),
    )
    .unwrap();
    assert!(checkout_of(&thief).is_err());

    let none = base.join("none");
    std::fs::create_dir(&none).unwrap();
    assert_eq!(checkout_of(&none).unwrap(), (none, None));
}

#[test]
fn a_command_sees_the_attachments_it_names() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path();
    std::fs::write(folder.join("a.png"), "").unwrap();
    std::fs::write(folder.join("b.png"), "").unwrap();
    std::fs::create_dir(folder.join("c")).unwrap();
    let at = folder.display();
    assert_eq!(
        named_in(
            folder,
            &format!("cp '{at}/a.png' .; ls {at}/c {at}/ {at}/none")
        ),
        [folder.join("a.png")]
    );
    assert_eq!(
        named_in(folder, &format!("See {at}/b.png.")),
        [folder.join("b.png")]
    );
    assert!(named_in(folder, "ls a.png").is_empty());
}

#[cfg(unix)]
#[test]
fn a_link_left_where_something_is_mounted_is_removed() {
    let (dir, out) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let home = dir.path();
    std::os::unix::fs::symlink(out.path(), home.join(".cargo")).unwrap();
    plain_inside(home, Path::new(".cargo/bin")).unwrap();
    assert!(
        std::fs::symlink_metadata(home.join(".cargo"))
            .unwrap()
            .is_dir()
    );
    assert!(std::fs::read_dir(out.path()).unwrap().next().is_none());
}
