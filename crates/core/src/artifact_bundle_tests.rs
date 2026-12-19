use std::{fs, path::Path, sync::Arc};

use anyhow::Result;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    artifact_bundle::{Guard, bundle},
    config::Config,
    model::Workspace,
    store::Store,
    workflow::execute,
};

fn write(dir: &Path, name: &str, body: impl AsRef<[u8]>) {
    let path = dir.join(name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
}

fn error(result: Result<crate::artifact_bundle::Bundle>) -> String {
    format!("{:#}", result.expect_err("bundling should fail"))
}

#[test]
fn a_page_and_the_files_it_links_become_one_page() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let site = dir.path().join("site");
    write(
        &site,
        "index.html",
        r#"<!DOCTYPE html>
<html><head>
<link rel="preconnect" href="https://fonts.gstatic.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Figtree&amp;display=swap">
<link rel="stylesheet" href="css/board.css" media="screen">
<link rel="icon" href="icon.svg">
<link rel="preload" href="fonts/figtree.woff2" as="font">
<!-- <script src="missing.js"></script> -->
<script>const markup = '<link rel="stylesheet" href="nowhere.css">';</script>
<script defer src="later.js"></script>
<script src="board.js" integrity="sha384-x"></script>
</head>
<body>
<img src="img/logo.png?v=3" srcset="img/logo.png 1x, img/logo%402x.png 2x" alt="Logo">
<div style='background: url("img/logo.png")'>Hi</div>
<a href="other.html">Elsewhere</a>
<textarea><img src="not-a-file.png"></textarea>
</body></html>"#,
    );
    write(
        &site,
        "css/board.css",
        "@import \"parts/type.css\" print;\nbody { background: url(../img/logo.png) }\n/* url(missing.png) */\n.x::after { content: 'url(nothing.png)' }\n",
    );
    write(
        &site,
        "css/parts/type.css",
        "@font-face { font-family: Figtree; src: url('../../fonts/figtree.woff2') format('woff2') }\n",
    );
    write(&site, "fonts/figtree.woff2", b"wOF2font");
    write(&site, "img/logo.png", b"\x89PNGlogo");
    write(&site, "img/logo@2x.png", b"\x89PNGlogo2x");
    write(
        &site,
        "icon.svg",
        "<svg xmlns='http://www.w3.org/2000/svg'/>",
    );
    write(&site, "later.js", "document.body.dataset.ready = 'yes';");
    write(
        &site,
        "board.js",
        "const closing = '</script>'; window.board = 1;",
    );

    let bundled = bundle(&site.join("index.html"), &Guard::default())?;
    let html = &bundled.html;

    assert!(!html.contains("css/board.css"), "{html}");
    assert!(html.contains("<style media=\"screen\">"), "{html}");
    assert!(html.contains(
        "@media print {\n@font-face { font-family: Figtree; src: url(data:font/woff2;base64,"
    ));
    assert!(html.contains("body { background: url(data:image/png;base64,"));
    assert!(html.contains("/* url(missing.png) */"), "comments stay");
    assert!(html.contains("content: 'url(nothing.png)'"), "strings stay");
    assert!(html.contains("<link rel=\"icon\" href=\"data:image/svg+xml;base64,"));
    assert!(
        !html.contains("rel=\"preload\""),
        "a preload of a bundled file goes"
    );
    assert!(html.contains("<!-- <script src=\"missing.js\"></script> -->"));
    assert!(
        html.contains(r#"href="nowhere.css">';</script>"#),
        "inline scripts stay"
    );
    assert!(html.contains("<script>const closing = '<\\/script>'; window.board = 1;</script>"));
    assert!(!html.contains("integrity"), "{html}");
    assert!(html.contains("src=\"data:image/png;base64,"));
    assert!(
        html.contains("srcset=\"data:image/png;base64,iVBOR"),
        "{html}"
    );
    assert!(html.contains(" 2x\""), "{html}");
    assert!(html.contains("<div style='background: url(data:image/png;base64,"));
    assert!(html.contains("<a href=\"other.html\">"));
    assert!(html.contains("<textarea><img src=\"not-a-file.png\"></textarea>"));
    // A deferred script runs where the body ends, after the page is parsed.
    let deferred = html
        .find("document.body.dataset.ready")
        .expect("deferred script inlined");
    assert!(deferred > html.find("</textarea>").unwrap());
    assert!(deferred < html.find("</body>").unwrap());
    assert!(html.contains("https://fonts.googleapis.com/css2?family=Figtree&amp;display=swap"));

    assert_eq!(
        bundled.files,
        [
            "index.html",
            "css/board.css",
            "css/parts/type.css",
            "fonts/figtree.woff2",
            "img/logo.png",
            "icon.svg",
            "later.js",
            "board.js",
            "img/logo@2x.png",
        ]
    );
    assert_eq!(
        bundled.offline,
        ["https://fonts.googleapis.com/css2?family=Figtree&display=swap"]
    );
    Ok(())
}

#[test]
fn a_folder_publishes_its_index_page() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(
        dir.path(),
        "index.html",
        "<!DOCTYPE html><html><body><script src=\"app.js\"></script></body></html>",
    );
    write(dir.path(), "app.js", "window.app = true;");
    let bundled = bundle(dir.path(), &Guard::default())?;
    assert!(bundled.html.contains("<script>window.app = true;</script>"));
    Ok(())
}

#[test]
fn only_files_in_the_pages_folder_are_read() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(dir.path(), "secret.css", "body { color: red }");
    write(
        dir.path(),
        "site/index.html",
        "<!DOCTYPE html><html><head><link rel=\"stylesheet\" href=\"../secret.css\"></head></html>",
    );
    let message = error(bundle(
        &dir.path().join("site/index.html"),
        &Guard::default(),
    ));
    assert!(message.contains("outside the page's folder"), "{message}");

    write(
        dir.path(),
        "site/index.html",
        "<!DOCTYPE html><html><body><img src=\"/../secret.css\"></body></html>",
    );
    let message = error(bundle(
        &dir.path().join("site/index.html"),
        &Guard::default(),
    ));
    assert!(message.contains("outside the page's folder"), "{message}");

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            dir.path().join("secret.css"),
            dir.path().join("site/linked.css"),
        )?;
        write(
            dir.path(),
            "site/index.html",
            "<!DOCTYPE html><html><head><link rel=\"stylesheet\" href=\"linked.css\"></head></html>",
        );
        let message = error(bundle(
            &dir.path().join("site/index.html"),
            &Guard::default(),
        ));
        assert!(message.contains("outside the page's folder"), "{message}");
    }
    Ok(())
}

#[test]
fn protected_and_git_folders_are_never_read() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(
        dir.path(),
        "data/index.html",
        "<!DOCTYPE html><html></html>",
    );
    let guard = Guard::denying(vec![
        crate::session::resolve_for_confinement(&dir.path().join("data")).unwrap(),
    ]);
    let message = error(bundle(&dir.path().join("data/index.html"), &guard));
    assert!(message.contains("its own folders"), "{message}");

    write(
        dir.path(),
        "repo/.git/page.html",
        "<!DOCTYPE html><html></html>",
    );
    let message = error(bundle(
        &dir.path().join("repo/.git/page.html"),
        &Guard::default(),
    ));
    assert!(message.contains("Git folder"), "{message}");
    Ok(())
}

#[test]
fn a_missing_file_and_a_page_that_isnt_html_are_named() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(
        dir.path(),
        "index.html",
        "<!DOCTYPE html><html><head><script src=\"gone.js\"></script></head></html>",
    );
    let message = error(bundle(&dir.path().join("index.html"), &Guard::default()));
    assert!(
        message.contains("index.html links gone.js, but there's no such file"),
        "{message}"
    );

    write(dir.path(), "notes.md", "# Notes");
    let message = error(bundle(&dir.path().join("notes.md"), &Guard::default()));
    assert!(message.contains("isn't an HTML page"), "{message}");

    let message = error(bundle(&dir.path().join("nowhere.html"), &Guard::default()));
    assert!(message.contains("There's no page at"), "{message}");
    Ok(())
}

#[test]
fn modules_that_load_other_files_are_refused() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(
        dir.path(),
        "index.html",
        "<!DOCTYPE html><html><body><script type=\"module\" src=\"app.js\"></script></body></html>",
    );
    write(
        dir.path(),
        "app.js",
        "import { draw } from './draw.js';\ndraw();",
    );
    let message = error(bundle(&dir.path().join("index.html"), &Guard::default()));
    assert!(
        message.contains("app.js loads other files as a module"),
        "{message}"
    );

    // A module that stands alone is kept a module.
    write(
        dir.path(),
        "app.js",
        "export const ready = true; const path = './draw.js';",
    );
    let bundled = bundle(&dir.path().join("index.html"), &Guard::default())?;
    assert!(
        bundled
            .html
            .contains("<script type=\"module\">export const ready = true;")
    );

    write(
        dir.path(),
        "index.html",
        "<!DOCTYPE html><html><body><script type=\"module\">await import(\"./late.js\");</script></body></html>",
    );
    let message = error(bundle(&dir.path().join("index.html"), &Guard::default()));
    assert!(
        message.contains("loads other files as a module"),
        "{message}"
    );
    Ok(())
}

#[test]
fn a_stylesheet_that_imports_itself_is_refused() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(
        dir.path(),
        "index.html",
        "<!DOCTYPE html><html><head><link rel=\"stylesheet\" href=\"a.css\"></head></html>",
    );
    write(dir.path(), "a.css", "@import url(b.css);");
    write(dir.path(), "b.css", "@import 'a.css';");
    let message = error(bundle(&dir.path().join("index.html"), &Guard::default()));
    assert!(message.contains("imports itself"), "{message}");
    Ok(())
}

#[test]
fn a_page_too_large_for_an_artifact_names_its_largest_files() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(
        dir.path(),
        "index.html",
        "<!DOCTYPE html><html><body><img src=\"photo.jpg\"><img src=\"other.jpg\"></body></html>",
    );
    write(dir.path(), "photo.jpg", vec![0_u8; 1024 * 1024]);
    write(dir.path(), "other.jpg", vec![1_u8; 700 * 1024]);
    let message = error(bundle(&dir.path().join("index.html"), &Guard::default()));
    assert!(
        message.contains("over the 2.0 MB an artifact holds"),
        "{message}"
    );
    assert!(message.contains("photo.jpg (1.0 MB)"), "{message}");
    Ok(())
}

struct Quiet;
impl Events for Quiet {
    fn emit(&self, _: &str, _: Value) -> Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn an_agent_publishes_a_page_from_its_files_and_again_after_changes() -> Result<()> {
    let root = tempfile::tempdir()?;
    let workspace = tempfile::tempdir()?;
    write(
        workspace.path(),
        "board/index.html",
        "<!DOCTYPE html><html><head><link rel=\"stylesheet\" href=\"board.css\"></head><body><h1>Board</h1><script src=\"board.js\"></script></body></html>",
    );
    write(workspace.path(), "board/board.css", "h1 { color: teal }");
    write(workspace.path(), "board/board.js", "window.round = 1;");
    let state = Arc::new(State::new(
        Install {
            root: root.path().into(),
            resource_dir: root.path().into(),
            system_config_dir: root.path().into(),
            version: "test".into(),
        },
        Store::open(root.path())?,
        Config::default(),
        None,
    )?);
    let core = Core::new(state, Arc::new(Quiet), Arc::new(NoopPlatform));
    let id = {
        let mut store = core.state.store.lock();
        let id = Uuid::new_v4().to_string();
        store.create(
            &id,
            "Designer",
            Workspace {
                cwd: workspace.path().to_string_lossy().into_owned(),
                repository: None,
                branch: None,
                head: None,
                dirty: false,
                observed_at: String::new(),
                remote: None,
            },
        )?;
        let mut designer = store.thread(&id)?;
        designer.active_turn = true;
        store.save_thread(&designer)?;
        id
    };

    let made = execute(
        &core,
        &id,
        "create_brief",
        json!({"title":"Design board","summary":"Round one","path":"board/index.html"}),
        true,
    )
    .await?;
    assert_eq!(
        made["fromFiles"]["files"],
        json!(["index.html", "board.css", "board.js"])
    );
    assert!(
        made.get("html").is_none(),
        "the agent isn't sent the page back"
    );
    let artifact = made["id"].as_str().unwrap().to_owned();
    let page = core.state.reader.lock().plan(&artifact)?;
    let html = page["html"].as_str().unwrap();
    assert!(
        html.contains("<style>\nh1 { color: teal }\n</style>"),
        "{html}"
    );
    assert!(
        html.contains("<script>window.round = 1;</script>"),
        "{html}"
    );

    // The agent changes a file and publishes again, without reading the page back.
    write(workspace.path(), "board/board.js", "window.round = 2;");
    let updated = execute(
        &core,
        &id,
        "update_brief",
        json!({"id": artifact, "summary": "Round two", "path": "board"}),
        true,
    )
    .await?;
    assert_eq!(
        updated["revision"],
        json!(made["revision"].as_u64().unwrap() + 1)
    );
    let page = core.state.reader.lock().plan(&artifact)?;
    assert!(page["html"].as_str().unwrap().contains("window.round = 2;"));
    assert_eq!(page["summary"], "Round two");

    // Only the agent, in its own turn, may name a path.
    let refused = execute(
        &core,
        &id,
        "create_brief",
        json!({"title":"From the window","summary":"No","path":"board/index.html"}),
        false,
    )
    .await
    .expect_err("the window can't publish files");
    assert!(
        format!("{refused:#}").contains("Only an agent"),
        "{refused:#}"
    );
    let both = execute(
        &core,
        &id,
        "update_brief",
        json!({"id": artifact, "path": "board", "edits": [{"old_string":"a","new_string":"b"}]}),
        true,
    )
    .await
    .expect_err("path and edits don't mix");
    assert!(format!("{both:#}").contains("path or edits"), "{both:#}");
    core.state.agent.shutdown();
    Ok(())
}
