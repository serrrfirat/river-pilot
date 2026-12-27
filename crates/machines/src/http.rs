//! The part of a REST call both providers share: send it, wait out a rate
//! limit, and turn a refusal into words for the user.

use std::time::Duration;

use anyhow::Result;
use reqwest::{RequestBuilder, Response, StatusCode};
use serde_json::Value;

use crate::provider::Trouble;

/// How long an ordinary call may take. Making a machine and running a
/// command set their own.
pub const CALL: Duration = Duration::from_secs(30);

/// How long one wait for a rate limit may be, and how many there are.
const MAX_WAIT: Duration = Duration::from_secs(20);
const TRIES: usize = 3;

/// Sends what `request` builds, again after a rate limit or a passing
/// outage, and returns the answer when it is a success. `name` is the
/// provider's, for the user.
///
/// A call that makes something passes `once`: an outage may have come after
/// the provider did it, so only a rate limit, which did nothing, sends it
/// again.
pub async fn send(
    name: &str,
    once: bool,
    request: impl Fn() -> RequestBuilder,
) -> Result<Response> {
    let mut tried = 0;
    loop {
        tried += 1;
        let answer = request().send().await;
        let (wait, trouble) = match answer {
            Ok(response) if response.status().is_success() => return Ok(response),
            Ok(response) => {
                let status = response.status();
                let wait = response
                    .headers()
                    .get("retry-after")
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.trim().parse().ok())
                    .map_or(Duration::from_secs(1), Duration::from_secs);
                let body = response.text().await.unwrap_or_default();
                let trouble = refusal(name, status, &body);
                let again =
                    status == StatusCode::TOO_MANY_REQUESTS || (!once && status.is_server_error());
                (again.then_some(wait), trouble)
            }
            Err(error) => {
                tracing::debug!(provider = name, error = %error.without_url(), "a provider's API did not answer");
                (
                    (!once).then_some(Duration::from_secs(1)),
                    Trouble::Unreachable(name.to_owned()),
                )
            }
        };
        match wait {
            Some(wait) if tried < TRIES && wait <= MAX_WAIT => tokio::time::sleep(wait).await,
            _ => return Err(trouble.into()),
        }
    }
}

/// What a refusal says, in words the user can act on. The providers' own
/// sentence is kept where they wrote one for people.
fn refusal(name: &str, status: StatusCode, body: &str) -> Trouble {
    let body: Value = serde_json::from_str(body).unwrap_or_default();
    let said = ["detail", "message", "error", "title"]
        .iter()
        .find_map(|key| body[*key].as_str())
        .map(str::trim)
        .filter(|said| !said.is_empty())
        .map(|said| said.chars().take(300).collect::<String>());
    let url = body["resolve_url"]
        .as_str()
        .filter(|url| url.starts_with("https://"))
        .map(str::to_owned);
    match status {
        StatusCode::UNAUTHORIZED => Trouble::Key(name.to_owned()),
        StatusCode::NOT_FOUND | StatusCode::GONE => Trouble::Missing,
        StatusCode::CONFLICT if body["code"] == "already_exists" => Trouble::Taken,
        StatusCode::PAYMENT_REQUIRED | StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
            Trouble::Account {
                said: said.map_or_else(
                    || format!("{name} refused it for this account"),
                    |said| format!("{name} says: {said}"),
                ),
                url,
            }
        }
        status if status.is_server_error() => Trouble::Unreachable(name.to_owned()),
        status => Trouble::Other(said.map_or_else(
            || format!("{name} refused it ({})", status.as_u16()),
            |said| format!("{name} says: {said}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_says_what_to_do() {
        let trouble = refusal(
            "Fly",
            StatusCode::PAYMENT_REQUIRED,
            r#"{"title":"Payment required","detail":"Add a card to start Sprites.","resolve_url":"https://fly.io/billing"}"#,
        );
        assert_eq!(
            trouble.to_string(),
            "Fly says: Add a card to start Sprites."
        );
        assert!(matches!(
            trouble,
            Trouble::Account { url: Some(url), .. } if url == "https://fly.io/billing"
        ));
        assert_eq!(
            refusal("Render", StatusCode::UNAUTHORIZED, "nope").to_string(),
            "Render did not accept the key"
        );
        // A page of HTML is never shown.
        assert_eq!(
            refusal("Render", StatusCode::BAD_REQUEST, "<html>…").to_string(),
            "Render refused it (400)"
        );
    }
}
