//! Links' cards: what is read from each server's kind of answer, which links
//! are read at all, and which addresses never are.

use reqwest::Url;
use serde_json::{Value, json};

use crate::page::{decode, harmless, head, public};
use crate::preview::{GitHub, State, github, github_preview, plain, preview_of, reader, serves};
use crate::registry::ToolInfo;

fn url(text: &str) -> Url {
    Url::parse(text).unwrap()
}

fn tool(name: &str, read_only: bool, schema: Value) -> ToolInfo {
    ToolInfo {
        name: name.to_owned(),
        title: None,
        description: String::new(),
        read_only,
        schema,
    }
}

#[test]
fn a_basecamp_card_says_where_it_stands_and_whose_it_is() {
    let answer = json!({"kind": "Card", "record": {
        "type": "Kanban::Card", "status": "active", "completed": false,
        "title": "Tide alerts by text message",
        "content": "<p><strong>What changes</strong></p><p><br></p><p>People get a text an hour before high tide &amp; can turn it off.</p><p>Next.</p>",
        "parent": {"type": "Kanban::Column", "title": "In review"},
        "bucket": {"name": "Alerts"},
        "creator": {"name": "Ana Lima"},
        "assignees": [{"name": "Bo Chen"}, {"name": "Cy Diaz"}],
        "comments_count": 4, "updated_at": "2026-12-19T14:04:35.795Z", "due_on": null,
    }});
    let card = preview_of(&answer).unwrap();
    assert_eq!(card.kind.as_deref(), Some("Card"));
    assert_eq!(card.status.as_deref(), Some("In review"));
    assert_eq!(card.place.as_deref(), Some("Alerts"));
    assert_eq!(card.people, ["Bo Chen", "Cy Diaz"]);
    assert_eq!(card.comments, Some(4));
    assert_eq!(
        card.body.as_deref(),
        Some("People get a text an hour before high tide & can turn it off.\n\nNext.")
    );
}

#[test]
fn a_basecamp_column_and_board_count_their_cards() {
    let column = preview_of(&json!({"record": {
        "type": "Kanban::Column", "status": "active", "title": "Triage", "cards_count": 7,
        "description": "Anyone adds cards here.",
        "parent": {"type": "Kanban::Board", "title": "Alerts"}, "bucket": {"name": "Alerts"},
    }}))
    .unwrap();
    assert_eq!((column.cards, column.status), (Some(7), None));
    assert_eq!(column.body.as_deref(), Some("Anyone adds cards here."));
    let board = preview_of(&json!({"record": {
        "type": "Kanban::Board", "title": "Alerts", "bucket": {"name": "Alerts"},
        "lists": [{"cards_count": 2}, {"cards_count": 3}],
    }}))
    .unwrap();
    assert_eq!((board.cards, board.place), (Some(5), None));
    assert_eq!(board.kind.as_deref(), Some("Card table"));
}

#[test]
fn a_linear_issue_and_a_notion_page_are_read() {
    let issue = preview_of(&json!({"entities": [{
        "type": "Issue", "title": "Label colours", "identifier": "TID-12", "status": "Backlog",
        "team": {"name": "Tides"}, "assignee": {"name": "Bo Chen"},
        "description": "Pick **two** colours.", "updatedAt": "2026-12-18T16:41:17Z",
    }]}))
    .unwrap();
    assert_eq!(issue.label.as_deref(), Some("TID-12"));
    assert_eq!(issue.status.as_deref(), Some("Backlog"));
    assert_eq!(issue.place.as_deref(), Some("Tides"));
    assert_eq!(issue.people, ["Bo Chen"]);
    assert_eq!(issue.body.as_deref(), Some("Pick **two** colours."));

    let page = preview_of(&json!({
        "metadata": {"type": "page"}, "title": "Launch plan",
        "text": "Here is the result:\n<page url=\"x\">\n<properties>\n{}\n</properties>\n<content>\n<toggle>\nHow to fill this in\n</toggle>\n<columns>\n<column>\nWe launch in <b>March</b>.\n</column>\n</columns>\n<page url=\"y\">\nChild\n</page>\n</content>\n</page>",
        "page_last_edited_at": "2026-11-19T15:04:31Z",
    }))
    .unwrap();
    assert_eq!(page.kind.as_deref(), Some("Page"));
    assert_eq!(page.body.as_deref(), Some("We launch in March."));
    assert!(preview_of(&json!({"ok": true})).is_none());
}

#[test]
fn only_read_only_tools_open_a_link() {
    let link = url("https://linear.app/tidewatch/issue/TID-12/label-colours");
    let by_url = json!({"required": ["url"]});
    let tools = [tool("get_by_url", false, by_url.clone())];
    assert!(reader(&tools, &link).is_none());
    let tools = [tool("open_page", true, by_url)];
    assert_eq!(
        reader(&tools, &link),
        Some(("open_page".into(), json!({"url": link.as_str()})))
    );
    let tools = [tool("get_issue", true, json!({"required": ["id"]}))];
    assert_eq!(
        reader(&tools, &link),
        Some(("get_issue".into(), json!({"id": "TID-12"})))
    );
    let tools = [tool("RetrieveEntities", true, json!({}))];
    let (_, arguments) = reader(&tools, &link).unwrap();
    assert_eq!(arguments["entities"][0]["type"], "Issue");
    assert!(reader(&tools, &url("https://linear.app/tidewatch/inbox")).is_none());
}

#[test]
fn hosts_belong_to_a_tool_by_their_whole_domain() {
    assert!(serves("basecamp", "app.basecamp.com"));
    assert!(serves("notion", "notion.so"));
    assert!(!serves("notion", "notnotion.so"));
    assert!(!serves("basecamp", "basecamp.com.example.net"));
}

#[test]
fn github_links_are_read_by_what_they_name() {
    let of = |text: &str| github(&url(text));
    let repository = || "tidewatch/app".to_owned();
    assert_eq!(
        of("https://github.com/tidewatch/app/pull/12#discussion_r1"),
        Some(GitHub::Issue(repository(), 12))
    );
    assert_eq!(
        of("https://github.com/tidewatch/app"),
        Some(GitHub::Repository(repository()))
    );
    assert_eq!(of("https://github.com/tidewatch/app/blob/main/a.rs"), None);
    assert_eq!(
        of("https://github.com/tidewatch/app/blob/main/docs/Plan.md#why"),
        Some(GitHub::Document(
            repository(),
            "main".into(),
            "docs/Plan.md".into()
        ))
    );
    assert_eq!(of("https://github.com/tidewatch/app/commit/../x"), None);
    assert_eq!(of("https://example.com/tidewatch/app/issues/1"), None);

    let issue = github_preview(
        &GitHub::Issue(repository(), 12),
        &json!({"title": "Count days once", "body": "Today was counted twice.", "state": "closed",
            "state_reason": null, "pull": true, "merged": true, "by": "ana", "comments": 0}),
    )
    .unwrap();
    assert_eq!(issue.status.as_deref(), Some("Merged"));
    assert_eq!(
        (issue.comments, issue.kind.as_deref()),
        (None, Some("Pull request"))
    );
}

#[test]
fn an_address_that_may_do_something_is_not_read() {
    assert!(harmless(&url(
        "https://example.com/blog/tides-explained?utm_source=x"
    )));
    assert!(harmless(&url("https://www.youtube.com/watch?v=abc123")));
    for risky in [
        "https://example.com/confirm?token=abc",
        "https://example.com/unsubscribe/42",
        "https://example.com/i/0123456789abcdef0123456789abcdef0123",
        "https://user:pass@example.com/",
    ] {
        assert!(!harmless(&url(risky)), "{risky}");
    }
}

#[test]
fn only_public_addresses_are_asked() {
    for inside in [
        "127.0.0.1",
        "10.0.0.8",
        "192.168.1.1",
        "169.254.169.254",
        "100.64.0.1",
        "0.0.0.0",
        "::1",
        "fd00::1",
        "fe80::1",
        "::ffff:127.0.0.1",
        "2002:7f00:1::",
        "64:ff9b::7f00:1",
    ] {
        assert!(!public(inside.parse().unwrap()), "{inside}");
    }
    assert!(public("93.184.216.34".parse().unwrap()));
    assert!(public("2606:2800:220:1::1".parse().unwrap()));
}

#[tokio::test]
async fn a_page_on_this_computer_is_refused() {
    for inside in [
        "https://localhost/",
        "https://127.0.0.1/",
        "http://example.com/",
    ] {
        assert!(crate::page::read(&url(inside)).await.is_err(), "{inside}");
    }
}

#[test]
fn a_page_is_told_by_its_own_words() {
    let page = head(
        "<html><head><title>Tides &#8211; Blog</title><meta charset=utf-8>\
         <meta property='og:title' content=\"Why tides rise twice &amp; fall twice\"/>\
         <META name=description content=\"The moon, mostly.\"></head><body><title>no</title>",
    )
    .unwrap();
    assert_eq!(page.state, State::Ready);
    assert_eq!(
        page.title.as_deref(),
        Some("Why tides rise twice & fall twice")
    );
    assert_eq!(page.body.as_deref(), Some("The moon, mostly."));
    assert_eq!(
        head("<title>Only é</title>").unwrap().title.as_deref(),
        Some("Only é")
    );
    assert!(head("<meta \" = > <p>nothing").is_none());
    assert_eq!(
        decode("a &amp;amp; &#x41; &bogus; & b"),
        "a &amp; A &bogus; & b"
    );
}

#[test]
fn plain_text_survives_odd_marks() {
    assert_eq!(plain("é < 3 and <3"), "é < 3 and <3");
    assert_eq!(plain("<div>1<br>2</div><pre>code</pre>"), "1 2");
}
