use super::*;

fn repository(text: &str) -> Repository {
    Repository::parse(text).unwrap()
}

#[test]
fn a_repository_is_read_from_its_name_and_its_addresses() {
    for text in [
        "Me/App",
        "https://github.com/me/app",
        "https://github.com/me/app.git",
        "git@github.com:me/app.git",
        "ssh://git@github.com/me/app",
    ] {
        assert_eq!(repository(text).to_string(), "me/app", "{text}");
    }
    for text in [
        "",
        "me",
        "me/",
        "../app",
        "me/app/x",
        "https://evil.test/me/app",
    ] {
        assert_eq!(Repository::parse(text), None, "{text}");
    }
}

#[test]
fn a_git_request_names_its_repository_and_way() {
    let app = || repository("me/app");
    let refs = |service: &str| web("GET", "/me/app.git/info/refs", service).unwrap();
    assert_eq!(
        refs("service=git-upload-pack"),
        Web::Refs(app(), Service::Fetch)
    );
    assert_eq!(
        refs("service=git-receive-pack"),
        Web::Refs(app(), Service::Push)
    );
    assert_eq!(
        web("POST", "/me/app/git-receive-pack", "").unwrap(),
        Web::Pack(app(), Service::Push)
    );
    assert_eq!(web("GET", "/me/app/releases", "").unwrap(), Web::Page);
    for (method, path, query) in [
        ("GET", "/me/app/info/refs", ""),
        ("GET", "/me/app/info/refs", "service=git-upload-pack&x=1"),
        (
            "GET",
            "/me/app/../other/info/refs",
            "service=git-upload-pack",
        ),
        ("GET", "/me/app/%2e%2e/other", ""),
        ("POST", "/session", ""),
        ("POST", "/me/app.git/info/lfs/objects/batch", ""),
        ("GET", "//evil.test/x", ""),
    ] {
        assert!(web(method, path, query).is_err(), "{method} {path}?{query}");
    }
}

#[test]
fn the_api_signs_only_the_threads_own_repository() {
    let own = |asked: &Repository| *asked == repository("me/app");
    let signed = || Api::Signed(repository("me/app"));
    for (method, path) in [
        ("GET", "/repos/me/app"),
        ("GET", "/repos/Me/App/pulls/3/files"),
        ("GET", "/repos/me/app/branches/feature%2Fx"),
        ("POST", "/repos/me/app/pulls"),
        ("PATCH", "/repos/me/app/pulls/3"),
        ("POST", "/repos/me/app/issues/3/comments"),
    ] {
        assert_eq!(api(method, path, own).unwrap(), signed(), "{method} {path}");
    }
    assert_eq!(
        api("GET", "/repos/me/other/contents/x", own).unwrap(),
        Api::Anonymous
    );
    assert_eq!(api("GET", "/user", own).unwrap(), Api::Anonymous);
    for (method, path) in [
        ("PUT", "/repos/me/app/pulls/3/merge"),
        ("POST", "/repos/me/app/merges"),
        ("PATCH", "/repos/me/app/git/refs/heads/main"),
        ("DELETE", "/repos/me/app/git/refs/heads/x"),
        ("PUT", "/repos/me/app/contents/README.md"),
        ("POST", "/repos/me/app/actions/workflows/x/dispatches"),
        ("POST", "/repos/me/app/keys"),
        ("PUT", "/repos/me/app/collaborators/them"),
        ("PATCH", "/repos/me/app"),
        ("DELETE", "/repos/me/app"),
        ("POST", "/repos/me/other/pulls"),
        ("POST", "/repos/me/app/pulls/3/reviews"),
        ("POST", "/user/repos"),
        ("POST", "/gists"),
        ("GET", "/repos/me/app/../other"),
        ("GET", "/repos/me/app/%2E%2e/other/contents/x"),
        ("GET", "/repos/me/app/x%2f..%2f..%2fother"),
    ] {
        assert!(api(method, path, own).is_err(), "{method} {path}");
    }
}

#[test]
fn a_question_that_changes_something_is_known() {
    for query in [
        "{ viewer { login } }",
        "query PullRequest($n: Int!) { repository(owner: \"a\", name: \"b\") { mutation } }",
        "query A { x(y: \"} mutation {\") }",
        "# mutation\nquery A { x }",
        "fragment F on X { subscription } query A { ...F }",
        "query A { x(y: \"\"\"a \\\"\"\" } mutation\"\"\") }",
    ] {
        assert!(only_reads(query), "{query}");
    }
    for query in [
        "mutation { mergePullRequest(input: {}) { x } }",
        "query A { x } mutation B { y }",
        "query A { x(y: \"\\\\\") } mutation B { y }",
        "\u{feff}mutation { x }",
        "query A { x } } mutation B { y",
        "query A { x(y: \"never closed) }",
        "subscription { x }",
    ] {
        assert!(!only_reads(query), "{query}");
    }
}

fn line(text: &str) -> Vec<u8> {
    format!("{:04x}{text}", text.len() + 4).into_bytes()
}

const OLD: &str = "1111111111111111111111111111111111111111";
const NEW: &str = "2222222222222222222222222222222222222222";
const NONE: &str = "0000000000000000000000000000000000000000";

#[test]
fn a_push_is_read_whole_before_it_is_judged() {
    let mut body = line(&format!(
        "{OLD} {NEW} refs/heads/a b\0 report-status agent=git\n"
    ));
    body.extend(line(&format!("{OLD} {NONE} refs/heads/gone\n")));
    assert_eq!(changes(&body).unwrap(), None);
    assert_eq!(changes(&body[..50]).unwrap(), None);
    body.extend(b"0000PACK....");
    let read = changes(&body).unwrap().unwrap();
    assert_eq!(read.len(), 2);
    assert_eq!(
        (read[0].name.as_str(), read[0].deletes),
        ("refs/heads/a b", false)
    );
    assert!(read[1].deletes);
    assert_eq!(changes(b"0000").unwrap().unwrap(), []);

    for body in [
        line("push-cert\0 report-status\n"),
        line("nonsense\n"),
        b"+004x".to_vec(),
        b"0003".to_vec(),
        b"PACK".to_vec(),
    ] {
        assert!(changes(&body).is_err(), "{body:?}");
    }
}

#[test]
fn a_push_goes_to_branches_other_than_the_main_one() {
    let to = |name: &str, deletes: bool| {
        vec![Change {
            name: name.to_owned(),
            deletes,
        }]
    };
    assert!(push(&to("refs/heads/work", false), Some("trunk"), false).is_ok());
    for (name, deletes) in [
        ("refs/heads/trunk", false),
        ("refs/heads/main", false),
        ("refs/heads/master", false),
        ("refs/heads/work", true),
        ("refs/tags/v1", false),
        ("refs/pull/1/head", false),
        ("HEAD", false),
    ] {
        assert!(
            push(&to(name, deletes), Some("trunk"), false).is_err(),
            "{name}"
        );
    }
    // One bad change among good ones stops the push.
    let mut both = to("refs/heads/work", false);
    both.extend(to("refs/heads/main", false));
    assert!(push(&both, Some("main"), false).is_err());
    assert!(push(&to("refs/heads/work", false), None, false).is_err());

    // Allowed the main branch, still no tag and no deletion.
    assert!(push(&to("refs/heads/main", false), None, true).is_ok());
    assert!(push(&to("refs/heads/main", true), None, true).is_err());
    assert!(push(&to("refs/tags/v1", false), None, true).is_err());
}

#[test]
fn sites_and_addresses() {
    assert!(is_site("Registry.npmjs.org", "registry.npmjs.org"));
    assert!(is_site("a.example.com", "*.example.com"));
    for (host, site) in [
        ("example.com", "*.example.com"),
        ("evilexample.com", "*.example.com"),
        ("example.com.evil.test", "example.com"),
        (".example.com", "*.example.com"),
    ] {
        assert!(!is_site(host, site), "{host} {site}");
    }
    for ip in ["1.1.1.1", "140.82.121.4", "2606:4700::1111"] {
        assert!(is_public(ip.parse().unwrap()), "{ip}");
    }
    for ip in [
        "127.0.0.1",
        "10.0.0.5",
        "169.254.169.254",
        "192.168.1.1",
        "100.100.100.200",
        "0.0.0.0",
        "::1",
        "::ffff:127.0.0.1",
        "fd00::1",
        "fe80::1",
        "2002:7f00:1::",
        "64:ff9b::7f00:1",
    ] {
        assert!(!is_public(ip.parse().unwrap()), "{ip}");
    }
}

#[test]
fn a_push_turned_away_says_why_the_way_git_reads_it() {
    let changes = [Change {
        name: "refs/heads/main".into(),
        deletes: false,
    }];
    let plain = turned_away(
        b"00aa1 2 refs/heads/main\0report-status\n",
        &changes,
        "no\nnever",
    );
    assert_eq!(
        String::from_utf8(plain.clone()).unwrap(),
        "000eunpack ok\n0020ng refs/heads/main no never\n0000"
    );
    let banded = turned_away(
        b"00aa1 2 refs/heads/main\0 report-status side-band-64k agent=git\n",
        &changes,
        "no\nnever",
    );
    let length = usize::from_str_radix(std::str::from_utf8(&banded[..4]).unwrap(), 16).unwrap();
    assert_eq!(banded[4], 1);
    assert_eq!(banded[5..length], plain);
    assert_eq!(banded[length..], *b"0000");
}
