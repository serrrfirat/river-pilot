//! OAuth for MCP servers, as MCP's authorization spec lays it out: find the
//! server's authorization server (RFC 9728, then RFC 8414 or OpenID
//! discovery), register River Pilot with it when it lets apps register
//! themselves (RFC 7591), then an authorization code with PKCE through a
//! loopback redirect, the token bound to the server (RFC 8707).

use anyhow::{Context, Result, anyhow, bail, ensure};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// What a `WWW-Authenticate: Bearer …` challenge names.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Challenge {
    pub resource_metadata: Option<String>,
    pub scope: Option<String>,
}

/// Reads the parameters of a Bearer challenge.
pub fn parse_challenge(header: &str) -> Challenge {
    let mut challenge = Challenge::default();
    let rest = header
        .trim_start()
        .get(6..)
        .filter(|_| {
            header
                .trim_start()
                .to_ascii_lowercase()
                .starts_with("bearer")
        })
        .unwrap_or_default();
    let mut chars = rest.chars().peekable();
    loop {
        while chars.peek().is_some_and(|c| *c == ',' || c.is_whitespace()) {
            chars.next();
        }
        let name: String = std::iter::from_fn(|| chars.next_if(|c| *c != '=' && *c != ','))
            .collect::<String>()
            .trim()
            .to_ascii_lowercase();
        if name.is_empty() || chars.next() != Some('=') {
            break;
        }
        let value: String = if chars.peek() == Some(&'"') {
            chars.next();
            let mut value = String::new();
            while let Some(c) = chars.next() {
                match c {
                    '\\' => value.extend(chars.next()),
                    '"' => break,
                    c => value.push(c),
                }
            }
            value
        } else {
            std::iter::from_fn(|| chars.next_if(|c| *c != ',')).collect::<String>()
        };
        let value = value.trim().to_owned();
        match name.as_str() {
            "resource_metadata" => challenge.resource_metadata = Some(value),
            "scope" => challenge.scope = Some(value),
            _ => {}
        }
    }
    challenge
}

/// An authorization server's endpoints (RFC 8414).
#[derive(Clone, Debug, Deserialize)]
pub struct Metadata {
    #[serde(default)]
    pub issuer: Option<String>,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    #[serde(default)]
    pub registration_endpoint: Option<String>,
    #[serde(default)]
    pub code_challenge_methods_supported: Option<Vec<String>>,
}

/// What signing in to one MCP server takes.
#[derive(Clone, Debug)]
pub struct Discovery {
    /// The resource the token is for (RFC 8707), when the server names one.
    pub resource: Option<String>,
    pub scope: Option<String>,
    pub metadata: Metadata,
}

/// A client River Pilot is at an authorization server.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Client {
    pub client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
}

/// Tokens a token endpoint gave.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    /// Unix seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
}

/// Where tokens are renewed: kept with the tokens so a refresh needs no
/// discovery.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub token_endpoint: String,
    pub client: Client,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
}

/// An endpoint River Pilot may send a code or token to: HTTPS, or HTTP to
/// this computer.
pub fn check_endpoint(url: &str) -> Result<Url> {
    let parsed = Url::parse(url).with_context(|| format!("{url} is not a URL"))?;
    let loopback = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    ensure!(
        parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback),
        "{url} is not an HTTPS address"
    );
    Ok(parsed)
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// The well-known addresses for `suffix` of `url`: with its path, then at
/// its root (RFC 8414 §3.1, RFC 9728 §3.1).
fn well_known(url: &Url, suffix: &str) -> Vec<Url> {
    let mut found = Vec::new();
    let path = url.path().trim_end_matches('/');
    let mut origin = url.clone();
    origin.set_query(None);
    origin.set_fragment(None);
    if !path.is_empty() {
        let mut with_path = origin.clone();
        with_path.set_path(&format!("/.well-known/{suffix}{path}"));
        found.push(with_path);
    }
    let mut root = origin;
    root.set_path(&format!("/.well-known/{suffix}"));
    found.push(root);
    found
}

async fn get_json(http: &reqwest::Client, url: &Url) -> Option<Value> {
    let response = http
        .get(url.clone())
        .header("MCP-Protocol-Version", crate::mcp::PROTOCOL)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json().await.ok()
}

/// Finds how to sign in to the MCP server at `server`, given the challenge
/// it answered an unauthenticated request with.
pub async fn discover(http: &reqwest::Client, server: &Url, challenge: &str) -> Result<Discovery> {
    let challenge = parse_challenge(challenge);
    // The protected resource's metadata: where the challenge says, else
    // at the well-known addresses.
    let mut candidates = Vec::new();
    if let Some(named) = &challenge.resource_metadata
        && let Ok(url) = check_endpoint(named)
    {
        candidates.push(url);
    }
    candidates.extend(well_known(server, "oauth-protected-resource"));
    let mut resource_metadata = None;
    for url in candidates {
        if let Some(found) = get_json(http, &url).await {
            resource_metadata = Some(found);
            break;
        }
    }
    let (issuer, resource, scopes_supported) = match &resource_metadata {
        Some(found) => {
            let issuer = found["authorization_servers"]
                .as_array()
                .and_then(|servers| servers.first())
                .and_then(Value::as_str)
                .context("The server names no authorization server")?;
            let resource = found["resource"].as_str().map(str::to_owned);
            if let Some(resource) = &resource {
                let parsed =
                    Url::parse(resource).context("The server names an invalid resource")?;
                ensure!(
                    same_origin(&parsed, server),
                    "The server claims to be {resource}, which is not where it is"
                );
            }
            let scopes = found["scopes_supported"].as_array().map(|scopes| {
                scopes
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" ")
            });
            (check_endpoint(issuer)?, resource, scopes)
        }
        // A server from before RFC 9728 support is its own authorization
        // server, at its origin.
        None => {
            let mut origin = server.clone();
            origin.set_path("/");
            origin.set_query(None);
            (origin, None, None)
        }
    };
    let metadata = authorization_server(http, &issuer).await?;
    check_endpoint(&metadata.authorization_endpoint)?;
    check_endpoint(&metadata.token_endpoint)?;
    if let Some(endpoint) = &metadata.registration_endpoint {
        check_endpoint(endpoint)?;
    }
    if let Some(methods) = &metadata.code_challenge_methods_supported {
        ensure!(
            methods.iter().any(|method| method == "S256"),
            "The server's sign-in does not support PKCE, which River Pilot needs"
        );
    }
    let scope = challenge
        .scope
        .or(scopes_supported)
        .filter(|scope| !scope.trim().is_empty());
    Ok(Discovery {
        resource: resource.or_else(|| Some(canonical_resource(server))),
        scope,
        metadata,
    })
}

/// The server's URL as a resource indicator: no fragment, no query.
fn canonical_resource(server: &Url) -> String {
    let mut url = server.clone();
    url.set_fragment(None);
    url.set_query(None);
    url.to_string()
}

async fn authorization_server(http: &reqwest::Client, issuer: &Url) -> Result<Metadata> {
    let mut candidates = well_known(issuer, "oauth-authorization-server");
    candidates.extend(well_known(issuer, "openid-configuration"));
    let mut issuer_suffixed = issuer.clone();
    let path = format!(
        "{}/.well-known/openid-configuration",
        issuer.path().trim_end_matches('/')
    );
    issuer_suffixed.set_path(&path);
    candidates.push(issuer_suffixed);
    for url in candidates {
        if let Some(found) = get_json(http, &url).await
            && let Ok(metadata) = serde_json::from_value::<Metadata>(found)
        {
            return Ok(metadata);
        }
    }
    // The 2025-03-26 fallbacks: the default paths at the origin.
    let at = |path: &str| {
        let mut url = issuer.clone();
        url.set_path(path);
        url.set_query(None);
        url.to_string()
    };
    Ok(Metadata {
        issuer: None,
        authorization_endpoint: at("/authorize"),
        token_endpoint: at("/token"),
        registration_endpoint: Some(at("/register")),
        code_challenge_methods_supported: None,
    })
}

/// Registers River Pilot as a public client with `redirect` (RFC 7591).
pub async fn register(http: &reqwest::Client, endpoint: &str, redirect: &str) -> Result<Client> {
    let response = http
        .post(check_endpoint(endpoint)?)
        .json(&json!({
            "client_name": "River Pilot",
            "redirect_uris": [redirect],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        }))
        .send()
        .await
        .context("Could not reach the server's app registration")?;
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        bail!(
            "The server did not let River Pilot register ({status}{})",
            body["error_description"]
                .as_str()
                .or(body["error"].as_str())
                .map(|text| format!(": {text}"))
                .unwrap_or_default()
        );
    }
    let client_id = body["client_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .context("The server's registration named no client")?;
    Ok(Client {
        client_id: client_id.to_owned(),
        client_secret: body["client_secret"].as_str().map(str::to_owned),
    })
}

/// The address the browser opens to sign in.
pub fn authorize_url(
    discovery: &Discovery,
    client: &Client,
    redirect: &str,
    challenge: &str,
    state: &str,
) -> Result<String> {
    let mut url = check_endpoint(&discovery.metadata.authorization_endpoint)?;
    {
        let mut query = url.query_pairs_mut();
        query.extend_pairs([
            ("response_type", "code"),
            ("client_id", client.client_id.as_str()),
            ("redirect_uri", redirect),
            ("code_challenge", challenge),
            ("code_challenge_method", "S256"),
            ("state", state),
        ]);
        if let Some(resource) = &discovery.resource {
            query.append_pair("resource", resource);
        }
        if let Some(scope) = &discovery.scope {
            query.append_pair("scope", scope);
        }
    }
    Ok(url.to_string())
}

/// Why a token request failed.
#[derive(Debug)]
pub enum TokenError {
    /// The server refused the grant: sign in again.
    Refused(String),
    Transient(anyhow::Error),
}

impl std::fmt::Display for TokenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TokenError::Refused(why) => write!(f, "The server refused the sign-in: {why}"),
            TokenError::Transient(error) => write!(f, "{error:#}"),
        }
    }
}

/// Sends `form` to the grant's token endpoint.
pub async fn token(
    http: &reqwest::Client,
    grant: &Grant,
    form: &[(&str, &str)],
    now: u64,
) -> Result<Tokens, TokenError> {
    let endpoint = check_endpoint(&grant.token_endpoint).map_err(TokenError::Transient)?;
    let mut form: Vec<(&str, &str)> = form.to_vec();
    form.push(("client_id", &grant.client.client_id));
    if let Some(secret) = &grant.client.client_secret {
        form.push(("client_secret", secret));
    }
    if let Some(resource) = &grant.resource {
        form.push(("resource", resource));
    }
    let response = http
        .post(endpoint)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&form)
        .send()
        .await
        .map_err(|error| {
            TokenError::Transient(anyhow!("Could not reach the sign-in server: {error}"))
        })?;
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let why = body["error_description"]
            .as_str()
            .or(body["error"].as_str())
            .unwrap_or("no reason given")
            .to_owned();
        return Err(if status.is_client_error() {
            TokenError::Refused(why)
        } else {
            TokenError::Transient(anyhow!("The sign-in server answered {status}: {why}"))
        });
    }
    let access_token = body["access_token"]
        .as_str()
        .filter(|token| !token.is_empty())
        .ok_or_else(|| TokenError::Refused("it sent no access token".to_owned()))?;
    Ok(Tokens {
        access_token: access_token.to_owned(),
        refresh_token: body["refresh_token"].as_str().map(str::to_owned),
        expires_at: body["expires_in"].as_u64().map(|seconds| now + seconds),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_bearer_challenge() {
        let challenge = parse_challenge(
            r#"Bearer error="invalid_token", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="read write""#,
        );
        assert_eq!(
            challenge.resource_metadata.as_deref(),
            Some("https://mcp.example.com/.well-known/oauth-protected-resource/mcp")
        );
        assert_eq!(challenge.scope.as_deref(), Some("read write"));
        assert_eq!(parse_challenge("Basic realm=x"), Challenge::default());
        assert_eq!(parse_challenge("Bearer"), Challenge::default());
    }

    #[test]
    fn well_known_tries_the_path_then_the_root() {
        let url = Url::parse("https://mcp.example.com/v1/mcp").unwrap();
        let found: Vec<String> = well_known(&url, "oauth-protected-resource")
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(
            found,
            [
                "https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp",
                "https://mcp.example.com/.well-known/oauth-protected-resource",
            ]
        );
    }

    #[test]
    fn endpoints_must_be_https_or_this_computer() {
        assert!(check_endpoint("https://auth.example.com/token").is_ok());
        assert!(check_endpoint("http://127.0.0.1:8080/token").is_ok());
        assert!(check_endpoint("http://auth.example.com/token").is_err());
        assert!(check_endpoint("javascript:alert(1)").is_err());
    }
}
