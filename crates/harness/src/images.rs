//! Prepare inline images for replay, without changing the saved conversation.

use std::{
    collections::VecDeque,
    sync::{Arc, LazyLock},
};

use anyhow::{Context, Result};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::messages::resize_image_base64;

pub(crate) const UNREADABLE: &str = "[An image was here, but it could not be sent.]";
// Match the 20 MiB view_image limit before allocating a base64 decode buffer.
pub(crate) const MAX_BASE64: usize = (20_usize * 1024 * 1024).div_ceil(3) * 4;
pub(crate) const MAX_DIMENSION: u32 = 2_000;
pub(crate) const MAX_BYTES: usize = 5_000_000;

/// OpenAI counts an image in squares of this many pixels a side, and refuses
/// the whole request when one image has more than `MAX_PATCHES` of them.
const PATCH: u32 = 32;
const MAX_PATCHES: u64 = 30_000;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Policy {
    Patches,
    Dimensions,
}

impl Policy {
    pub(crate) fn resize(self, width: u32, height: u32, bytes: usize) -> bool {
        match self {
            Self::Patches => {
                u64::from(width.div_ceil(PATCH)) * u64::from(height.div_ceil(PATCH)) > MAX_PATCHES
            }
            Self::Dimensions => {
                width > MAX_DIMENSION || height > MAX_DIMENSION || bytes > MAX_BYTES
            }
        }
    }
}

#[derive(Clone)]
pub(crate) struct Prepared {
    pub media_type: &'static str,
    pub resized: Option<Arc<str>>,
}

struct Entry {
    key: (Policy, [u8; 32]),
    prepared: Option<Prepared>,
}

impl Entry {
    fn bytes(&self) -> usize {
        self.prepared
            .as_ref()
            .and_then(|image| image.resized.as_deref())
            .map_or(0, str::len)
    }
}

/// Every model call replays history. Cache successes and failures, never
/// originals or decoder errors. Only clone shared handles under the lock.
pub(crate) fn prepare(data: &str, policy: Policy) -> Option<Prepared> {
    const ENTRIES: usize = 256;
    const RESIZED_BYTES: usize = 16 * 1024 * 1024;
    static CACHE: LazyLock<Mutex<VecDeque<Entry>>> =
        LazyLock::new(|| Mutex::new(VecDeque::with_capacity(ENTRIES)));
    if data.len() > MAX_BASE64 {
        return None;
    }
    let key = (policy, Sha256::digest(data).into());
    if let Some(hit) = CACHE.lock().iter().find(|entry| entry.key == key) {
        return hit.prepared.clone();
    }
    let prepared = resize_image_base64(data, policy)
        .ok()
        .map(|(media_type, resized)| Prepared {
            media_type,
            resized: resized.map(Arc::from),
        });
    let entry = Entry {
        key,
        prepared: prepared.clone(),
    };
    let mut cache = CACHE.lock();
    let mut bytes = cache.iter().map(Entry::bytes).sum::<usize>() + entry.bytes();
    while cache.len() >= ENTRIES || bytes > RESIZED_BYTES {
        let Some(oldest) = cache.pop_front() else {
            return prepared;
        };
        bytes -= oldest.bytes();
    }
    cache.push_back(entry);
    prepared
}

/// Validate only the outgoing Responses or Chat Completions body. A single
/// unreadable image in the saved history would otherwise break every follow-up.
pub(crate) async fn fit(mut body: Value) -> Result<Value> {
    if parts(&mut body).all(|part| url(part).is_none()) {
        return Ok(body);
    }
    // Decoding a large picture takes long enough to hold up other threads' work.
    tokio::task::spawn_blocking(move || {
        parts(&mut body).for_each(fit_part);
        body
    })
    .await
    .context("preparing a request's images")
}

fn parts(body: &mut Value) -> impl Iterator<Item = &mut Value> {
    let list = if body.get("input").is_some() {
        "input"
    } else {
        "messages"
    };
    body.get_mut(list)
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .filter_map(|message| message.get_mut("content")?.as_array_mut())
        .flatten()
}

/// The image's URL: the value itself in a Responses part, inside an object in
/// a Chat Completions one.
fn url(part: &mut Value) -> Option<&mut Value> {
    match part["type"].as_str()? {
        "input_image" => part.get_mut("image_url"),
        "image_url" => part.get_mut("image_url")?.get_mut("url"),
        _ => None,
    }
}

fn fit_part(part: &mut Value) {
    let Some(url) = url(part) else { return };
    let Some(inline) = url.as_str().and_then(|url| url.strip_prefix("data:")) else {
        return;
    };
    if let Some((mime, data)) = inline.split_once(";base64,")
        && let Some(image) = prepare(data, Policy::Patches)
    {
        if image.resized.is_some() || mime != image.media_type {
            let data = image.resized.as_deref().unwrap_or(data);
            *url = Value::String(format!("data:{};base64,{data}", image.media_type));
        }
        return;
    }
    let kind = if part["type"] == "input_image" {
        "input_text"
    } else {
        "text"
    };
    *part = json!({"type": kind, "text": UNREADABLE});
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use axum::{Json, Router, extract::State, routing::post};
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use image::ImageReader;
    use tokio::sync::mpsc;

    use super::*;
    use crate::{
        chat::ChatClient,
        item::{Content, Item},
        responses::{
            AuthScheme, Credential, Endpoint, HttpClient, Request, ResponsesClient, RetryPolicy,
        },
    };

    fn data_url(width: u32, height: u32) -> String {
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::new_luma8(width, height)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        crate::item::data_url("image/png", bytes.get_ref())
    }

    fn dimensions(url: &str) -> (u32, u32) {
        let (_, data) = url.split_once(";base64,").unwrap();
        ImageReader::new(Cursor::new(STANDARD.decode(data).unwrap()))
            .with_guessed_format()
            .unwrap()
            .into_dimensions()
            .unwrap()
    }

    /// Replay one history, including a later text-only turn, through each client.
    async fn sent(images: &[String]) -> [Value; 2] {
        async fn keep(State(seen): State<Arc<Mutex<Vec<Value>>>>, Json(body): Json<Value>) {
            seen.lock().push(body);
        }
        let seen = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route("/v1/responses", post(keep))
            .route("/v1/chat/completions", post(keep))
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let endpoint = Endpoint {
            base_url: format!("http://{address}/v1"),
            auth: AuthScheme::Bearer,
            credential: Credential::Token("key".into()),
        };
        let mut message = Item::user_text("Compare these");
        let Item::Message(inner) = &mut message else {
            unreachable!()
        };
        inner.content.extend(
            images
                .iter()
                .cloned()
                .map(|image_url| Content::InputImage { image_url }),
        );
        let request = Request {
            input: vec![message, Item::user_text("What changed?")],
            ..Request::preview("gpt-test", "", String::new())
        };
        let retry = RetryPolicy {
            attempts: 1,
            ..RetryPolicy::default()
        };
        let clients: [Box<dyn ResponsesClient>; 2] = [
            Box::new(HttpClient::new(endpoint.clone(), retry.clone()).unwrap()),
            Box::new(ChatClient::new(endpoint, retry).unwrap()),
        ];
        for client in clients {
            let (sink, _events) = mpsc::channel(64);
            // The server answers with no stream: only what it was sent matters.
            let _ = client.stream(&request, sink).await;
        }
        let mut bodies = seen.lock();
        assert_eq!(bodies.len(), 2);
        [bodies.remove(0), bodies.remove(0)]
    }

    #[tokio::test]
    async fn an_image_past_the_patch_limit_is_scaled_down_on_the_wire() {
        // 250 by 120 patches is the limit itself; a row more is past it.
        let (largest, past) = (data_url(8000, 3840), data_url(8000, 3841));
        // The size in this third image's header is intact, but its pixels are missing.
        let truncated = past[.."data:image/png;base64,".len() + 64].to_owned();
        for mut body in sent(&[largest.clone(), past, truncated]).await {
            assert!(parts(&mut body).any(|part| part["text"] == UNREADABLE));
            let urls: Vec<_> = parts(&mut body)
                .filter_map(|part| url(part)?.as_str())
                .collect();
            assert_eq!(urls.len(), 2);
            assert!(urls[0] == largest, "an image within the limit changed");
            assert_eq!(dimensions(urls[1]), (2000, 960));
            assert!(urls[1].starts_with("data:image/jpeg;base64,"));
        }
    }

    // Synthetic 1x2 RGBA8 PNG with valid chunk CRCs. IDAT inflates to 1,000
    // bytes instead of 10; the second scanline starts with invalid filter 255.
    const BROKEN: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAAFElEQVR4nGNgAIL/DKNgFIyCYQwA4zIBAOWaKPgAAAAASUVORK5CYII=";

    #[tokio::test]
    async fn bad_images_in_history_do_not_poison_text_followups_on_either_wire() {
        assert_eq!(dimensions(BROKEN), (1, 2));
        let valid = data_url(3, 4);
        let remote = "https://example.com/a.png";
        let invalid = [
            BROKEN,
            "data:image/png;base64,not!base64",
            "data:image/heic;base64,bm90IGFuIGltYWdl",
            "data:image/png,missing-encoding",
        ];
        let mut images = invalid.map(String::from).to_vec();
        images.insert(1, valid.clone());
        images.push(remote.into());
        let [responses, chat] = sent(&images).await;
        for (body, list, kind) in [
            (&responses, "input", "input_text"),
            (&chat, "messages", "text"),
        ] {
            let users: Vec<_> = body[list]
                .as_array()
                .unwrap()
                .iter()
                .filter(|item| item["role"] == "user")
                .collect();
            assert_eq!(users.len(), 2);
            let parts = users[0]["content"].as_array().unwrap();
            assert_eq!(parts.len(), 7);
            assert_eq!(parts[0]["text"], "Compare these");
            for i in [1, 3, 4, 5] {
                assert_eq!(parts[i], json!({"type":kind, "text": UNREADABLE}));
            }
            for (i, url) in [(2, valid.as_str()), (6, remote)] {
                if list == "input" {
                    assert_eq!(parts[i]["image_url"], url);
                } else {
                    assert_eq!(parts[i]["image_url"]["url"], url);
                }
            }
            let followup = &users[1]["content"];
            assert_eq!(
                followup.as_str().or_else(|| followup[0]["text"].as_str()),
                Some("What changed?")
            );
            let wire = body.to_string();
            for bad in invalid {
                assert!(!wire.contains(bad.split_once(',').unwrap().1));
            }
        }
    }

    #[test]
    fn other_inline_image_clients_also_replace_bad_scanlines_without_mutating_history() {
        let request = Request {
            input: vec![Item::user(vec![Content::InputImage {
                image_url: BROKEN.into(),
            }])],
            ..Request::preview("test", "", String::new())
        };
        let before = request.body();
        let note = json!({"type":"text", "text":UNREADABLE});
        assert_eq!(
            crate::messages::body(&request).unwrap()["messages"][0]["content"][0],
            note
        );
        assert_eq!(
            crate::interactions::body(&request).unwrap()["input"][0]["content"][0],
            note
        );
        assert_eq!(request.body(), before);
    }

    #[test]
    fn cached_resizes_are_shared_but_do_not_change_other_limits() {
        let url = data_url(2001, 2);
        let data = url.split_once(',').unwrap().1;
        let resized = || prepare(data, Policy::Dimensions).unwrap().resized.unwrap();
        assert!(Arc::ptr_eq(&resized(), &resized()));
        assert!(prepare(data, Policy::Patches).unwrap().resized.is_none());
    }
}
