//! A web page's own title and description, for a link's card. An agent may
//! have written the address, so the read carries nothing of the user's: no
//! cookies, no referrer, https only, to public addresses only, and never to
//! an address that looks as if opening it does something or proves who you
//! are.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use futures_util::StreamExt;
use reqwest::{Url, header, redirect};

use crate::preview::{Preview, State};

const WAIT: Duration = Duration::from_secs(8);
const HOPS: usize = 5;
/// How much of a page is read: its title and description are at its top.
const MAX_PAGE: usize = 512 * 1024;

/// Whether opening `url` only shows a page, as far as its address tells: a
/// link that signs someone in, confirms or unsubscribes carries a token, in
/// its query or as a long run of letters and digits in its path.
pub fn harmless(url: &Url) -> bool {
    const PLAIN: &[&str] = &[
        "v", "t", "id", "p", "q", "page", "tab", "lang", "hl", "list",
    ];
    url.username().is_empty()
        && url.password().is_none()
        && url.query_pairs().all(|(key, value)| {
            (PLAIN.contains(&key.as_ref()) || key.starts_with("utm_")) && value.len() <= 64
        })
        && url.path_segments().is_none_or(|mut parts| {
            parts.all(|part| {
                !["unsubscribe", "logout", "signout", "sign-out"]
                    .contains(&part.to_ascii_lowercase().as_str())
                    && part
                        .split(|c: char| !c.is_ascii_alphanumeric())
                        .all(|run| run.len() < 32)
            })
        })
}

/// Whether `ip` is on the public internet, so a link can never have this
/// computer ask something on its own network.
pub fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => public_v4(ip),
        IpAddr::V6(ip) => public_v6(ip),
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a >= 224
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_documentation()
        || (a == 100 && (64..128).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (18..20).contains(&b)))
}

fn public_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return public_v4(v4);
    }
    let parts = ip.segments();
    // Only 2000::/3 is given out, less documentation, Teredo and 6to4, which
    // can hold a private IPv4 address.
    (parts[0] & 0xe000) == 0x2000
        && parts[0] != 0x2002
        && !(parts[0] == 0x2001 && (parts[1] == 0 || parts[1] == 0x0db8))
}

/// Reads the page at `url`, following its redirects, each checked as the
/// first was.
pub async fn read(url: &Url) -> Result<Preview> {
    tokio::time::timeout(WAIT, follow(url))
        .await
        .context("The page did not answer in time")?
}

async fn follow(url: &Url) -> Result<Preview> {
    let mut at = url.clone();
    for _ in 0..HOPS {
        ensure!(harmless(&at), "Its address may do more than show a page");
        let response = open(&at).await?;
        if response.status().is_redirection() {
            let next = response
                .headers()
                .get(header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .context("A redirect to nowhere")?;
            at = at.join(next).context("A redirect to nowhere")?;
            continue;
        }
        ensure!(response.status().is_success(), "{}", response.status());
        let html = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|kind| kind.starts_with("text/html"));
        ensure!(html, "Not a page");
        ensure!(!sign_in(&at), "It asks to sign in");
        let mut stream = response.bytes_stream();
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            bytes.extend_from_slice(&chunk?);
            if bytes.len() >= MAX_PAGE {
                break;
            }
        }
        return head(&String::from_utf8_lossy(&bytes)).context("The page has no title");
    }
    bail!("Too many redirects")
}

/// Asks for one page at an address looked up here and checked, so the name
/// cannot lead somewhere else when the request looks it up again.
async fn open(url: &Url) -> Result<reqwest::Response> {
    ensure!(
        url.scheme() == "https" && url.port().is_none(),
        "Only https pages are read"
    );
    let host = url
        .host_str()
        .context("No host")?
        .trim_matches(['[', ']'])
        .to_owned();
    let found: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 443))
        .await?
        .collect();
    ensure!(
        !found.is_empty() && found.iter().all(|address| public(address.ip())),
        "Not on the public internet"
    );
    let http = rustls_provider::http_client()
        .no_proxy()
        .redirect(redirect::Policy::none())
        .referer(false)
        .resolve_to_addrs(&host, &found)
        .build()?;
    Ok(http
        .get(url.clone())
        .header(header::ACCEPT, "text/html")
        .header(header::USER_AGENT, "Mozilla/5.0 (compatible; RiverPilot)")
        .send()
        .await?)
}

/// Whether a redirect ended at a sign-in page, whose title says nothing of
/// the link.
fn sign_in(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    let path = url.path().to_ascii_lowercase();
    ["accounts.", "login.", "auth.", "signin."]
        .iter()
        .any(|start| host.starts_with(start))
        || path
            .split('/')
            .any(|part| ["login", "signin", "sign-in", "sign_in", "servicelogin"].contains(&part))
}

/// What a page says of itself: its share title and description, else its
/// `<title>` and description.
pub fn head(html: &str) -> Option<Preview> {
    let (mut title, mut about, mut site) = (None, None, None);
    let (mut plain_title, mut plain_about) = (None, None);
    let lower = html.to_ascii_lowercase();
    let mut at = 0;
    while let Some(start) = lower[at..].find('<').map(|found| at + found) {
        at = start + 1;
        if lower[start..].starts_with("<body") {
            break;
        }
        if plain_title.is_none() && lower[start..].starts_with("<title") {
            let open = start + lower[start..].find('>')? + 1;
            let close = lower[open..].find("</title").map(|end| open + end)?;
            plain_title = said(&html[open..close]);
            at = close;
        } else if lower[start..].starts_with("<meta") {
            let tag = attributes(&html[start + 5..]);
            let get = |name: &str| {
                tag.iter()
                    .find(|(key, _)| key.eq_ignore_ascii_case(name))
                    .map(|(_, value)| value.as_str())
            };
            let content = get("content").and_then(said);
            let name = get("property").or(get("name")).unwrap_or_default();
            match name.to_ascii_lowercase().as_str() {
                "og:title" => title = title.or(content),
                "og:description" => about = about.or(content),
                "og:site_name" => site = site.or(content),
                "description" => plain_about = plain_about.or(content),
                _ => {}
            }
        }
    }
    let mut preview = Preview::of(State::Ready);
    preview.title = Some(title.or(plain_title)?);
    preview.body = about.or(plain_about);
    preview.source = site;
    Some(preview)
}

/// A tag's attributes, up to its `>`.
fn attributes(tag: &str) -> Vec<(&str, String)> {
    let mut found = Vec::new();
    let mut rest = tag;
    loop {
        rest = rest.trim_start_matches(|c: char| c.is_whitespace() || c == '/');
        if rest.is_empty() || rest.starts_with('>') {
            return found;
        }
        let end = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '=' | '>'))
            .unwrap_or(rest.len());
        let name = &rest[..end];
        rest = rest[end..].trim_start();
        let Some(value) = rest.strip_prefix('=') else {
            // A stray quote or the like: step over it.
            if end == 0 {
                rest = &rest[rest.chars().next().map_or(0, char::len_utf8)..];
            }
            found.push((name, String::new()));
            continue;
        };
        let value = value.trim_start();
        let (value, after) = match value.chars().next() {
            Some(quote @ ('"' | '\'')) => {
                let value = &value[1..];
                let end = value.find(quote).unwrap_or(value.len());
                (&value[..end], value.get(end + 1..).unwrap_or_default())
            }
            _ => {
                let end = value
                    .find(|c: char| c.is_whitespace() || c == '>')
                    .unwrap_or(value.len());
                (&value[..end], &value[end..])
            }
        };
        found.push((name, value.to_owned()));
        rest = after;
    }
}

/// Text from a page as one line, or none.
fn said(text: &str) -> Option<String> {
    let line = decode(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!line.is_empty()).then(|| line.chars().take(600).collect())
}

/// `text` with its HTML character references read.
pub fn decode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let read = rest[1..]
            .find(';')
            .filter(|end| *end <= 10)
            .and_then(|end| Some((letter(&rest[1..=end])?, end + 2)));
        match read {
            Some((letter, end)) => {
                out.push(letter);
                rest = &rest[end..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn letter(name: &str) -> Option<char> {
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{a0}',
        "ndash" => '–',
        "mdash" => '—',
        "hellip" => '…',
        "middot" => '·',
        "lsquo" => '‘',
        "rsquo" => '’',
        "ldquo" => '“',
        "rdquo" => '”',
        _ => {
            let digits = name.strip_prefix('#')?;
            let code = match digits.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => digits.parse().ok()?,
            };
            char::from_u32(code)?
        }
    })
}
