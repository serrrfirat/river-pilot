//! The user's own browser's sign-ins, in River Pilot's browser. A sign-in is
//! a site's cookies, and cookies are as good as passwords, so:
//!
//! - nothing is read until the user picks a browser and its sites in the
//!   window; a browser tab's page can call none of this (`app.rs`), and no
//!   agent tool does;
//! - the browser's own key comes from the Keychain, which asks the user, and
//!   stays in this process's memory;
//! - a cookie goes from the browser's file to the tabs' store and nowhere
//!   else: the window hears site names and counts, the log neither;
//! - each goes in as a cookie for this run only, whatever its expiry, so
//!   WebKit is not given it to save. The user's browser stays the one that
//!   keeps it, and the next run reads it again ([`sign_in_sync`]).
//!
//! Browsers built on Chromium keep cookies alike on macOS: an SQLite file in
//! each profile, its values under AES-128-CBC with a key made from the
//! password in the "<name> Safe Storage" Keychain item.
//!
//! Safari's file is not encrypted; macOS instead keeps other apps out of its folder. The user
//! picking that folder in an open panel lets River Pilot into it and nothing more, where Full
//! Disk Access would open the whole disk to it and to the agents it runs. macOS may end that
//! access when River Pilot quits, and the user is then asked for the folder again.

use serde::Serialize;
use tauri::AppHandle;

/// A profile of a browser on this computer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Source {
    /// `<browser>/<profile folder>`, as the other commands take it.
    id: String,
    browser: String,
    /// What the user calls the profile, where the browser has more than one.
    #[serde(skip_serializing_if = "Option::is_none")]
    profile: Option<String>,
}

/// Why sign-ins could not be read, as the window tells it apart.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", content = "message", rename_all = "camelCase")]
pub enum Refusal {
    /// The user, or macOS, said no to the browser's key.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Denied,
    /// macOS keeps River Pilot out of the browser's folder until the user picks it
    /// ([`sign_in_allow`]).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Access,
    Failed(String),
}

impl From<String> for Refusal {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

#[derive(Debug, Serialize)]
pub struct Synced {
    /// When the browser's cookies were read, in milliseconds since 1970: the next sync's `since`.
    at: i64,
    cookies: usize,
    /// Whether a sign-in of the page asked about changed, so it should load again.
    reload: bool,
}

/// The browsers whose sign-ins can be used here, the last used first.
#[tauri::command]
pub async fn sign_in_browsers() -> Vec<Source> {
    #[cfg(target_os = "macos")]
    return {
        let mut found = tokio::task::spawn_blocking(|| chromium::sources(&macos::support()))
            .await
            .unwrap_or_default();
        // Every Mac has it, and whether it was used is not to be seen without asking: it is last.
        found.push(safari::source());
        found
    };
    #[cfg(not(target_os = "macos"))]
    Vec::new()
}

/// The sites `source` may be signed in to, the last visited first (Safari's: the last signed in
/// to). Their names are not encrypted, so this asks for no key.
#[tauri::command]
pub async fn sign_in_sites(source: String) -> Result<Vec<String>, Refusal> {
    #[cfg(target_os = "macos")]
    return macos::blocking(move || {
        if source == safari::ID {
            return safari::sites(&macos::safari_cookies()?).map_err(Refusal::from);
        }
        chromium::sites(&chromium::find(&macos::support(), &source)?).map_err(Refusal::from)
    })
    .await;
    #[cfg(not(target_os = "macos"))]
    {
        drop(source);
        Err(unsupported())
    }
}

/// Asks the user, in macOS's own open panel, to let River Pilot into `source`'s folder of
/// cookies. False when they close it.
#[tauri::command]
pub async fn sign_in_allow(app: AppHandle, source: String) -> Result<bool, Refusal> {
    #[cfg(target_os = "macos")]
    return macos::allow(&app, &source).await;
    #[cfg(not(target_os = "macos"))]
    {
        drop((app, source));
        Err(unsupported())
    }
}

/// Brings the sign-ins of `sites` (every site for none) from `source` to the browser tabs.
///
/// `asked` is the user choosing them: all are brought, and the Keychain may ask. Otherwise it is
/// keeping them in step: only what changed in the user's browser after `since`, so a newer
/// sign-in made in a tab stays, and, the first time in a run, what the tabs do not have. A key
/// the user has refused is not asked for again until they choose once more.
#[tauri::command]
pub async fn sign_in_sync(
    app: AppHandle,
    source: String,
    sites: Option<Vec<String>>,
    since: Option<i64>,
    asked: bool,
    url: Option<String>,
) -> Result<Synced, Refusal> {
    #[cfg(target_os = "macos")]
    return macos::sync(&app, source, sites, since.unwrap_or(0), asked, url).await;
    #[cfg(not(target_os = "macos"))]
    {
        drop((app, source, sites, since, asked, url));
        Err(unsupported())
    }
}

/// Signs the browser tabs out of `sites`, or of every site for none.
#[tauri::command]
pub async fn sign_in_clear(app: AppHandle, sites: Option<Vec<String>>) -> Result<(), Refusal> {
    #[cfg(target_os = "macos")]
    return macos::clear(&app, sites).await;
    #[cfg(not(target_os = "macos"))]
    {
        drop((app, sites));
        Err(unsupported())
    }
}

#[cfg(not(target_os = "macos"))]
fn unsupported() -> Refusal {
    Refusal::Failed("River Pilot's browser is on macOS only".to_owned())
}

/// The site a host is part of: `github.com` for `gist.github.com`, and the host itself where
/// it is under no public suffix, as `localhost` or an address.
#[cfg(any(target_os = "macos", test))]
fn site(host: &str) -> &str {
    let host = host.trim_start_matches('.');
    if host.parse::<std::net::IpAddr>().is_ok() {
        return host;
    }
    psl::domain_str(host).unwrap_or(host)
}

#[cfg(any(target_os = "macos", test))]
fn chosen(sites: Option<&[String]>, host: &str) -> bool {
    sites.is_none_or(|sites| sites.iter().any(|each| each == site(host)))
}

#[cfg(any(target_os = "macos", test))]
/// One cookie, its value in the clear. It has no `Debug`, so none is ever printed.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct Cookie {
    pub domain: String,
    pub name: String,
    pub value: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: Option<&'static str>,
    /// When the browser last changed it (Safari's: made it), in milliseconds since 1970.
    pub updated: i64,
}

#[cfg(any(target_os = "macos", test))]
mod chromium {
    use std::path::{Path, PathBuf};

    use aes::cipher::{BlockCipherDecrypt, KeyInit};
    use rusqlite::Connection;
    use sha2::{Digest, Sha256};

    use super::{Cookie, Source, chosen, site};

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub struct Browser {
        id: &'static str,
        name: &'static str,
        /// Its folder of profiles, in Application Support.
        folder: &'static str,
        /// Its key's service in the Keychain.
        pub service: &'static str,
    }

    const BROWSERS: [Browser; 7] = [
        Browser {
            id: "dia",
            name: "Dia",
            folder: "Dia/User Data",
            service: "Dia Safe Storage",
        },
        Browser {
            id: "chrome",
            name: "Chrome",
            folder: "Google/Chrome",
            service: "Chrome Safe Storage",
        },
        Browser {
            id: "arc",
            name: "Arc",
            folder: "Arc/User Data",
            service: "Arc Safe Storage",
        },
        Browser {
            id: "brave",
            name: "Brave",
            folder: "BraveSoftware/Brave-Browser",
            service: "Brave Safe Storage",
        },
        Browser {
            id: "edge",
            name: "Edge",
            folder: "Microsoft Edge",
            service: "Microsoft Edge Safe Storage",
        },
        Browser {
            id: "vivaldi",
            name: "Vivaldi",
            folder: "Vivaldi",
            service: "Vivaldi Safe Storage",
        },
        Browser {
            id: "chromium",
            name: "Chromium",
            folder: "Chromium",
            service: "Chromium Safe Storage",
        },
    ];

    /// A profile's cookie file and whose it is.
    pub struct Profile {
        pub browser: &'static Browser,
        cookies: PathBuf,
    }

    /// The first database version whose values start with the SHA-256 of their host.
    const HASHED_HOSTS: i64 = 24;
    /// Chromium counts microseconds from 1601.
    const EPOCH_MS: i64 = 11_644_473_600_000;

    fn cookie_file(profile: &Path) -> Option<PathBuf> {
        ["Network/Cookies", "Cookies"]
            .iter()
            .map(|name| profile.join(name))
            .find(|file| file.is_file())
    }

    /// The profiles in `support`, the user's Application Support, that have cookies.
    pub fn sources(support: &Path) -> Vec<Source> {
        let mut found = Vec::new();
        for browser in &BROWSERS {
            let folder = support.join(browser.folder);
            let names = profile_names(&folder);
            let Ok(entries) = fs_err::read_dir(&folder) else {
                continue;
            };
            let profiles: Vec<_> = entries
                .flatten()
                .filter_map(|entry| {
                    let key = entry.file_name().into_string().ok()?;
                    if key != "Default" && !key.starts_with("Profile ") {
                        return None;
                    }
                    let file = cookie_file(&entry.path())?;
                    let used = fs_err::metadata(file).ok()?.modified().ok()?;
                    Some((used, key))
                })
                .collect();
            let several = profiles.len() > 1;
            for (used, key) in profiles {
                let profile = several.then(|| {
                    names
                        .get(&key)
                        .and_then(|entry| entry.get("name")?.as_str())
                        .unwrap_or(&key)
                        .to_owned()
                });
                found.push((
                    used,
                    Source {
                        id: format!("{}/{key}", browser.id),
                        browser: browser.name.to_owned(),
                        profile,
                    },
                ));
            }
        }
        found.sort_by_key(|(used, _)| std::cmp::Reverse(*used));
        found.into_iter().map(|(_, source)| source).collect()
    }

    fn profile_names(folder: &Path) -> serde_json::Map<String, serde_json::Value> {
        fs_err::read(folder.join("Local State"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .and_then(|state| state.pointer("/profile/info_cache")?.as_object().cloned())
            .unwrap_or_default()
    }

    /// The profile `id` names, only if [`sources`] lists it.
    pub fn find(support: &Path, id: &str) -> Result<Profile, String> {
        let gone = || "That browser profile is no longer there".to_owned();
        if !sources(support).iter().any(|source| source.id == id) {
            return Err(gone());
        }
        let (browser, key) = id.split_once('/').ok_or_else(gone)?;
        let browser = BROWSERS
            .iter()
            .find(|each| each.id == browser)
            .ok_or_else(gone)?;
        let cookies = cookie_file(&support.join(browser.folder).join(key)).ok_or_else(gone)?;
        Ok(Profile { browser, cookies })
    }

    /// Runs `read` on a copy of the profile's cookies: the browser holds its own file locked
    /// while it runs. The copy is in a folder only this user can open, gone when this returns,
    /// and its values are still encrypted.
    fn open<T>(
        profile: &Profile,
        read: impl FnOnce(&Connection) -> rusqlite::Result<T>,
    ) -> Result<T, String> {
        let failed = |error: &dyn std::fmt::Display| {
            format!("Reading {}'s cookies: {error}", profile.browser.name)
        };
        let folder = tempfile::tempdir().map_err(|error| failed(&error))?;
        let copy = folder.path().join("Cookies");
        fs_err::copy(&profile.cookies, &copy).map_err(|error| failed(&error))?;
        // A change the browser is in the middle of is finished or undone from these.
        for suffix in ["-journal", "-wal"] {
            let beside = |file: &Path| {
                let mut name = file.as_os_str().to_owned();
                name.push(suffix);
                PathBuf::from(name)
            };
            let from = beside(&profile.cookies);
            if from.is_file() {
                fs_err::copy(from, beside(&copy)).map_err(|error| failed(&error))?;
            }
        }
        let db = Connection::open(&copy).map_err(|error| failed(&error))?;
        read(&db).map_err(|error| failed(&error))
    }

    fn now() -> i64 {
        (chrono::Utc::now().timestamp_millis() + EPOCH_MS) * 1000
    }

    /// The sites with a cookie no script can read, as a sign-in's is, the last visited first.
    pub fn sites(profile: &Profile) -> Result<Vec<String>, String> {
        let hosts = open(profile, |db| {
            db.prepare(
                "SELECT host_key FROM cookies \
                 WHERE is_httponly = 1 AND top_frame_site_key = '' \
                   AND (has_expires = 0 OR expires_utc > ?1) \
                 GROUP BY host_key ORDER BY max(last_access_utc) DESC",
            )?
            .query_map([now()], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()
        })?;
        let mut seen = std::collections::HashSet::new();
        Ok(hosts
            .iter()
            .map(|host| site(host).to_owned())
            .filter(|site| seen.insert(site.clone()))
            .collect())
    }

    /// The cookies of `sites`, or of every site. One under a key this one does not open, or
    /// kept for a site only inside another, is left out.
    pub fn cookies(
        profile: &Profile,
        key: &[u8; 16],
        sites: Option<&[String]>,
    ) -> Result<Vec<Cookie>, String> {
        open(profile, |db| {
            let version: i64 = db
                .query_row("SELECT value FROM meta WHERE key = 'version'", [], |row| {
                    row.get::<_, String>(0)
                })?
                .parse()
                .unwrap_or(0);
            let mut statement = db.prepare(
                "SELECT host_key, name, value, encrypted_value, path, is_secure, is_httponly, \
                        samesite, last_update_utc \
                 FROM cookies \
                 WHERE top_frame_site_key = '' AND (has_expires = 0 OR expires_utc > ?1)",
            )?;
            let mut rows = statement.query([now()])?;
            let mut found = Vec::new();
            while let Some(row) = rows.next()? {
                let domain: String = row.get(0)?;
                if !chosen(sites, &domain) {
                    continue;
                }
                let encrypted: Vec<u8> = row.get(3)?;
                let value = if encrypted.is_empty() {
                    row.get(2)?
                } else {
                    let host = (version >= HASHED_HOSTS).then_some(domain.as_str());
                    match decrypt(key, &encrypted, host) {
                        Some(value) => value,
                        None => continue,
                    }
                };
                found.push(Cookie {
                    domain,
                    name: row.get(1)?,
                    value,
                    path: row.get(4)?,
                    secure: row.get(5)?,
                    http_only: row.get(6)?,
                    same_site: match row.get(7)? {
                        1 => Some("lax"),
                        2 => Some("strict"),
                        _ => None,
                    },
                    updated: row.get::<_, i64>(8)? / 1000 - EPOCH_MS,
                });
            }
            Ok(found)
        })
    }

    /// The key Chromium makes on macOS from its Keychain password.
    pub fn key(password: &[u8]) -> [u8; 16] {
        pbkdf2::pbkdf2_hmac_array::<sha1::Sha1, 16>(password, b"saltysalt", 1003)
    }

    /// A `v10` value in the clear: AES-128-CBC from an IV of spaces, padded as PKCS#7. `host`
    /// is whose hash it must start with.
    fn decrypt(key: &[u8; 16], value: &[u8], host: Option<&str>) -> Option<String> {
        let sealed = value.strip_prefix(b"v10")?;
        if sealed.is_empty() || sealed.len() % 16 != 0 {
            return None;
        }
        let cipher = aes::Aes128::new(&(*key).into());
        let mut before = [b' '; 16];
        let mut clear = Vec::with_capacity(sealed.len());
        for chunk in sealed.chunks_exact(16) {
            let chunk: [u8; 16] = chunk.try_into().ok()?;
            let mut block = chunk.into();
            cipher.decrypt_block(&mut block);
            clear.extend(block.iter().zip(before).map(|(byte, mask)| byte ^ mask));
            before = chunk;
        }
        let padding = usize::from(*clear.last()?);
        if !(1..=16).contains(&padding) {
            return None;
        }
        let end = clear.len() - padding;
        if clear[end..]
            .iter()
            .any(|byte| usize::from(*byte) != padding)
        {
            return None;
        }
        clear.truncate(end);
        let text = match host {
            Some(host) => clear.strip_prefix(Sha256::digest(host.as_bytes()).as_slice())?,
            None => &clear,
        };
        String::from_utf8(text.to_vec()).ok()
    }

    #[cfg(test)]
    mod tests {
        use aes::cipher::BlockCipherEncrypt;

        use super::*;

        fn seal(key: &[u8; 16], clear: &[u8]) -> Vec<u8> {
            let cipher = aes::Aes128::new(&(*key).into());
            let padding = 16 - clear.len() % 16;
            let mut padded = clear.to_vec();
            padded.extend(std::iter::repeat_n(padding as u8, padding));
            let mut before = [b' '; 16];
            let mut sealed = b"v10".to_vec();
            for chunk in padded.chunks_exact(16) {
                let mut block = [0; 16];
                for (index, byte) in chunk.iter().enumerate() {
                    block[index] = byte ^ before[index];
                }
                let mut block = block.into();
                cipher.encrypt_block(&mut block);
                before = block.into();
                sealed.extend(before);
            }
            sealed
        }

        fn hashed(host: &str, value: &str) -> Vec<u8> {
            [Sha256::digest(host.as_bytes()).as_slice(), value.as_bytes()].concat()
        }

        /// A made-up Dia profile with made-up cookies.
        fn dia(support: &Path, version: i64, key: &[u8; 16]) {
            let profile = support.join("Dia/User Data/Default");
            fs_err::create_dir_all(&profile).unwrap();
            let db = Connection::open(profile.join("Cookies")).unwrap();
            db.execute_batch(
                "CREATE TABLE meta (key TEXT, value TEXT);
                 CREATE TABLE cookies (host_key TEXT, top_frame_site_key TEXT, name TEXT,
                   value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER,
                   is_secure INTEGER, is_httponly INTEGER, last_access_utc INTEGER,
                   has_expires INTEGER, samesite INTEGER, last_update_utc INTEGER);",
            )
            .unwrap();
            db.execute(
                "INSERT INTO meta VALUES ('version', ?1)",
                [version.to_string()],
            )
            .unwrap();
            let later = now() + 1_000_000_000;
            let rows: [(&str, &str, &str, i64, i64, i64); 6] = [
                (".github.example.com", "", "session", 1, 30, later),
                ("gist.example.com", "", "gist", 1, 10, later),
                ("app.example.co.uk", "", "uk", 1, 40, later),
                ("tracker.example.net", "", "seen", 0, 50, later),
                (
                    "inside.example.org",
                    "https://example.com",
                    "in",
                    1,
                    60,
                    later,
                ),
                ("old.example.org", "", "old", 1, 70, 1),
            ];
            for (host, frame, name, http_only, access, expires) in rows {
                let value = format!("value of {name}");
                let clear = if version >= HASHED_HOSTS {
                    hashed(host, &value)
                } else {
                    value.into_bytes()
                };
                db.execute(
                    "INSERT INTO cookies VALUES (?1, ?2, ?3, '', ?4, '/', ?5, 1, ?6, ?7, 1, 1, ?8)",
                    rusqlite::params![
                        host,
                        frame,
                        name,
                        seal(key, &clear),
                        expires,
                        http_only,
                        access,
                        (1_700_000_000_000 + EPOCH_MS) * 1000
                    ],
                )
                .unwrap();
            }
        }

        #[test]
        fn makes_chromiums_key() {
            // PBKDF2-HMAC-SHA1 of "peanuts", computed with Python's hashlib.
            let expected: [u8; 16] = [
                0xd9, 0xa0, 0x9d, 0x49, 0x9b, 0x4e, 0x1b, 0x74, 0x61, 0xf2, 0x8e, 0x67, 0x97, 0x2c,
                0x6d, 0xbd,
            ];
            assert_eq!(key(b"peanuts"), expected);
        }

        #[test]
        fn lists_sites_and_reads_only_the_chosen_ones() {
            let support = tempfile::tempdir().unwrap();
            let key = key(b"made up");
            dia(support.path(), 24, &key);
            assert_eq!(
                sources(support.path()),
                [Source {
                    id: "dia/Default".to_owned(),
                    browser: "Dia".to_owned(),
                    profile: None
                }]
            );
            let profile = find(support.path(), "dia/Default").unwrap();
            assert_eq!(sites(&profile).unwrap(), ["example.co.uk", "example.com"]);
            let only = ["example.com".to_owned()];
            let read = cookies(&profile, &key, Some(&only)).unwrap();
            let named: Vec<_> = read
                .iter()
                .map(|each| (each.domain.as_str(), each.value.as_str()))
                .collect();
            assert_eq!(
                named,
                [
                    (".github.example.com", "value of session"),
                    ("gist.example.com", "value of gist")
                ]
            );
            assert_eq!(read[0].updated, 1_700_000_000_000);
            assert_eq!(read[0].same_site, Some("lax"));
            // Every site: not one kept inside another, nor one that has expired.
            assert_eq!(cookies(&profile, &key, None).unwrap().len(), 4);
        }

        #[test]
        fn reads_values_from_before_hosts_were_hashed() {
            let support = tempfile::tempdir().unwrap();
            let key = key(b"made up");
            dia(support.path(), 20, &key);
            let profile = find(support.path(), "dia/Default").unwrap();
            let read = cookies(&profile, &key, None).unwrap();
            assert_eq!(read[0].value, "value of session");
        }

        #[test]
        fn a_value_it_cannot_open_is_left_out() {
            let key = key(b"made up");
            let sealed = seal(&key, &hashed("a.example", "value"));
            assert_eq!(
                decrypt(&key, &sealed, Some("a.example")).as_deref(),
                Some("value")
            );
            assert!(decrypt(&key, &sealed, Some("b.example")).is_none());
            assert!(decrypt(&super::key(b"other"), &sealed, Some("a.example")).is_none());
            assert!(decrypt(&key, b"v20 something else", None).is_none());
            assert!(decrypt(&key, b"v10", None).is_none());
        }

        #[test]
        fn finds_only_profiles_it_lists() {
            let support = tempfile::tempdir().unwrap();
            dia(support.path(), 24, &key(b"made up"));
            for id in [
                "dia/../Default",
                "dia/Profile 9",
                "safari/Default",
                "dia",
                "",
            ] {
                assert!(find(support.path(), id).is_err(), "{id}");
            }
        }
    }
}

/// Safari's own cookies: those of its default profile, all other profiles keeping theirs apart.
///
/// `Cookies.binarycookies` is "cook", the number of pages and each one's size (big-endian), then
/// the pages. A page is a mark, the number of its cookies and where each starts (little-endian
/// from here on). A cookie is, by offset: its size (0), flags (8), where its domain, name, path
/// and value start (16, 20, 24, 28), and when it expires (40) and was made (48), in seconds since
/// 2001. Text ends at a zero byte.
#[cfg(any(target_os = "macos", test))]
mod safari {
    use super::{Cookie, Source, chosen, site};

    pub const ID: &str = "safari/Default";
    /// Its folder of cookies, in the user's home.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub const FOLDER: &str = "Library/Containers/com.apple.Safari/Data/Library/Cookies";
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub const FILE: &str = "Cookies.binarycookies";

    const SECURE: u32 = 0x1;
    const HTTP_ONLY: u32 = 0x4;
    const SAME_SITE: u32 = 0x38;
    const LAX: u32 = 0x28;
    const STRICT: u32 = 0x38;
    /// Seconds from 1970 to 2001.
    const EPOCH: f64 = 978_307_200.0;

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn source() -> Source {
        Source {
            id: ID.to_owned(),
            browser: "Safari".to_owned(),
            profile: None,
        }
    }

    fn bytes<const N: usize>(from: &[u8], at: usize) -> Option<[u8; N]> {
        from.get(at..at.checked_add(N)?)?.try_into().ok()
    }

    fn little(from: &[u8], at: usize) -> Option<u32> {
        bytes(from, at).map(u32::from_le_bytes)
    }

    fn big(from: &[u8], at: usize) -> Option<usize> {
        bytes(from, at).map(|four| u32::from_be_bytes(four) as usize)
    }

    /// The text at the offset that `field` holds.
    fn text(record: &[u8], field: usize) -> Option<String> {
        let rest = record.get(little(record, field)? as usize..)?;
        let end = rest.iter().position(|byte| *byte == 0)?;
        String::from_utf8(rest[..end].to_vec()).ok()
    }

    /// When `field` says, in milliseconds since 1970.
    fn when(record: &[u8], field: usize) -> Option<i64> {
        let seconds = f64::from_le_bytes(bytes(record, field)?);
        Some(((seconds + EPOCH) * 1000.0) as i64)
    }

    /// The cookie at the start of `from`, and when it expires.
    fn cookie(from: &[u8]) -> Option<(Cookie, i64)> {
        let record = from.get(..little(from, 0)? as usize)?;
        let flags = little(record, 8)?;
        Some((
            Cookie {
                domain: text(record, 16)?,
                name: text(record, 20)?,
                path: text(record, 24)?,
                value: text(record, 28)?,
                secure: flags & SECURE != 0,
                http_only: flags & HTTP_ONLY != 0,
                same_site: match flags & SAME_SITE {
                    LAX => Some("lax"),
                    STRICT => Some("strict"),
                    _ => None,
                },
                updated: when(record, 48)?,
            },
            when(record, 40)?,
        ))
    }

    /// Every cookie in `file` that has not expired. One that is not as expected is left out.
    fn all(file: &[u8]) -> Option<Vec<Cookie>> {
        if !file.starts_with(b"cook") {
            return None;
        }
        let pages = big(file, 4)?;
        let mut start = pages.checked_mul(4)?.checked_add(8)?;
        let now = chrono::Utc::now().timestamp_millis();
        let mut found = Vec::new();
        for index in 0..pages {
            let end = start.checked_add(big(file, 8 + index * 4)?)?;
            let page = file.get(start..end)?;
            start = end;
            for index in 0..little(page, 4)? as usize {
                let at = little(page, 8 + index * 4)? as usize;
                found.extend(
                    page.get(at..)
                        .and_then(cookie)
                        .filter(|(_, expires)| *expires > now)
                        .map(|(cookie, _)| cookie),
                );
            }
        }
        Some(found)
    }

    fn read(file: &[u8]) -> Result<Vec<Cookie>, String> {
        all(file).ok_or_else(|| "Safari's cookies are not in a form River Pilot knows".to_owned())
    }

    /// The sites with a cookie no script can read, as a sign-in's is, the newest first.
    pub fn sites(file: &[u8]) -> Result<Vec<String>, String> {
        let mut cookies = read(file)?;
        cookies.retain(|cookie| cookie.http_only);
        cookies.sort_by_key(|cookie| std::cmp::Reverse(cookie.updated));
        let mut seen = std::collections::HashSet::new();
        Ok(cookies
            .iter()
            .map(|cookie| site(&cookie.domain).to_owned())
            .filter(|site| seen.insert(site.clone()))
            .collect())
    }

    /// The cookies of `sites`, or of every site.
    pub fn cookies(file: &[u8], sites: Option<&[String]>) -> Result<Vec<Cookie>, String> {
        let mut cookies = read(file)?;
        cookies.retain(|cookie| chosen(sites, &cookie.domain));
        Ok(cookies)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        const LATER: f64 = 4_000_000_000.0;

        fn record(host: &str, name: &str, flags: u32, expires: f64, made: f64) -> Vec<u8> {
            let mut record = vec![0; 56];
            for (field, text) in [
                (16, host),
                (20, name),
                (24, "/"),
                (28, &*format!("value of {name}")),
            ] {
                let at = record.len() as u32;
                record[field..field + 4].copy_from_slice(&at.to_le_bytes());
                record.extend(text.as_bytes());
                record.push(0);
            }
            let size = record.len() as u32;
            record[..4].copy_from_slice(&size.to_le_bytes());
            record[8..12].copy_from_slice(&flags.to_le_bytes());
            record[40..48].copy_from_slice(&expires.to_le_bytes());
            record[48..56].copy_from_slice(&made.to_le_bytes());
            record
        }

        fn page(records: &[Vec<u8>]) -> Vec<u8> {
            let mut page = vec![0, 0, 1, 0];
            page.extend((records.len() as u32).to_le_bytes());
            let mut at = 12 + 4 * records.len();
            for record in records {
                page.extend((at as u32).to_le_bytes());
                at += record.len();
            }
            page.extend([0; 4]);
            page.extend(records.concat());
            page
        }

        /// A made-up file of made-up cookies.
        fn file() -> Vec<u8> {
            let pages = [
                page(&[
                    record(".example.com", "session", 0x2d, LATER, 10.0),
                    record("old.example.org", "old", 0x5, 1.0, 40.0),
                ]),
                page(&[
                    record("app.example.co.uk", "uk", 0x4, LATER, 30.0),
                    record("seen.example.net", "seen", 0x1, LATER, 50.0),
                ]),
            ];
            let mut file = b"cook".to_vec();
            file.extend((pages.len() as u32).to_be_bytes());
            for page in &pages {
                file.extend((page.len() as u32).to_be_bytes());
            }
            file.extend(pages.concat());
            file.extend([0; 12]);
            file
        }

        #[test]
        fn lists_sites_and_reads_only_the_chosen_ones() {
            let file = file();
            assert_eq!(sites(&file).unwrap(), ["example.co.uk", "example.com"]);
            let read = cookies(&file, Some(&["example.com".to_owned()])).unwrap();
            assert_eq!(read.len(), 1);
            assert_eq!(read[0].domain, ".example.com");
            assert_eq!(read[0].value, "value of session");
            assert_eq!(read[0].same_site, Some("lax"));
            assert!(read[0].secure && read[0].http_only);
            assert_eq!(read[0].updated, 978_307_210_000);
            assert_eq!(cookies(&file, None).unwrap().len(), 3);
        }

        #[test]
        fn a_file_cut_short_or_of_another_kind_is_refused() {
            let file = file();
            assert!(sites(b"SQLite format 3").is_err());
            assert!(sites(b"").is_err());
            for end in 0..file.len() - 12 {
                assert!(sites(&file[..end]).is_err(), "{end}");
            }
            // Offsets that point nowhere lose their cookie, not the rest.
            let mut bad = file;
            bad[16 + 8..16 + 12].copy_from_slice(&u32::MAX.to_le_bytes());
            assert_eq!(cookies(&bad, None).unwrap().len(), 2);
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::{
        cell::Cell,
        collections::{HashMap, HashSet},
        path::PathBuf,
        rc::Rc,
        sync::LazyLock,
        time::Duration,
    };

    use block2::RcBlock;
    use objc2::{MainThreadMarker, rc::Retained, runtime::AnyObject};
    use objc2_app_kit::{NSModalResponse, NSModalResponseOK, NSOpenPanel};
    use objc2_foundation::{
        NSArray, NSHTTPCookie, NSHTTPCookieDomain, NSHTTPCookieName, NSHTTPCookiePath,
        NSHTTPCookiePropertyKey, NSHTTPCookieSecure, NSHTTPCookieValue, NSMutableDictionary,
        NSString, NSURL, NSUUID, ns_string,
    };
    use objc2_web_kit::{WKHTTPCookieStore, WKWebsiteDataStore};
    use security_framework::item::{ItemClass, ItemSearchOptions, SearchResult};
    use tauri::{AppHandle, Manager, Url};
    use tokio::sync::{Mutex, oneshot};

    use super::{Cookie, Refusal, Synced, chosen, chromium, safari, site};

    /// How long WebKit may take over a call to its cookie store.
    const STORE: Duration = Duration::from_secs(10);

    #[derive(Default)]
    struct State {
        /// Each browser's key, by its Keychain service.
        keys: HashMap<&'static str, [u8; 16]>,
        /// The keys the user has said no to.
        refused: HashSet<&'static str>,
        /// The profiles read since River Pilot started.
        read: HashSet<String>,
    }

    /// Held for a whole sync, so two never write over each other or ask twice.
    static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);

    pub fn support() -> PathBuf {
        home().join("Library/Application Support")
    }

    pub async fn blocking<T: Send + 'static>(
        work: impl FnOnce() -> Result<T, Refusal> + Send + 'static,
    ) -> Result<T, Refusal> {
        tokio::task::spawn_blocking(work)
            .await
            .map_err(|error| Refusal::Failed(error.to_string()))?
    }

    fn home() -> PathBuf {
        std::env::home_dir().unwrap_or_default()
    }

    /// Safari's file of cookies, once the user has let River Pilot into its folder.
    pub fn safari_cookies() -> Result<Vec<u8>, Refusal> {
        fs_err::read(home().join(safari::FOLDER).join(safari::FILE)).map_err(|error| {
            match error.kind() {
                std::io::ErrorKind::PermissionDenied => Refusal::Access,
                std::io::ErrorKind::NotFound => {
                    Refusal::Failed("Safari has no cookies yet".to_owned())
                }
                _ => Refusal::Failed(format!("Reading Safari's cookies: {error}")),
            }
        })
    }

    pub async fn allow(app: &AppHandle, source: &str) -> Result<bool, Refusal> {
        if source != safari::ID {
            return Err(Refusal::Failed("That browser needs no folder".to_owned()));
        }
        let folder = home().join(safari::FOLDER);
        let path = folder.to_string_lossy().into_owned();
        let (send, receive) = oneshot::channel();
        app.run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let panel = NSOpenPanel::openPanel(mtm);
            panel.setCanChooseDirectories(true);
            panel.setCanChooseFiles(false);
            panel.setAllowsMultipleSelection(false);
            panel.setDirectoryURL(Some(&NSURL::fileURLWithPath_isDirectory(
                &NSString::from_str(&path),
                true,
            )));
            panel.setMessage(Some(ns_string!(
                "Safari keeps its sign-ins in this folder. Click Allow to let River Pilot read them."
            )));
            panel.setPrompt(Some(ns_string!("Allow")));
            let send = Cell::new(Some(send));
            let shown = panel.clone();
            let done = RcBlock::new(move |response: NSModalResponse| {
                let picked = (response == NSModalResponseOK)
                    .then(|| shown.URLs().firstObject()?.path())
                    .flatten()
                    .map(|path| PathBuf::from(path.to_string()));
                if let Some(send) = send.take() {
                    drop(send.send(picked));
                }
            });
            panel.beginWithCompletionHandler(&done);
        })
        .map_err(|error| Refusal::Failed(error.to_string()))?;
        let picked = receive
            .await
            .map_err(|error| Refusal::Failed(error.to_string()))?;
        match picked {
            None => Ok(false),
            // Only the folder itself lets River Pilot in: one around it does not.
            Some(picked) if picked == folder => Ok(true),
            Some(_) => Err(Refusal::Failed(
                "That was another folder. Click Allow without choosing a different one".to_owned(),
            )),
        }
    }

    /// The key under `service`, which macOS asks the user about.
    fn keychain_key(service: &str) -> Result<[u8; 16], Refusal> {
        const NOT_FOUND: i32 = -25300;
        /// Cancelled, a wrong password, and no way to ask.
        const DENIED: [i32; 3] = [-128, -25293, -25308];
        let found = ItemSearchOptions::new()
            .class(ItemClass::generic_password())
            .service(service)
            .load_data(true)
            .limit(1)
            .search()
            .map_err(|error| match error.code() {
                code if DENIED.contains(&code) => Refusal::Denied,
                NOT_FOUND => Refusal::Failed(format!("The Keychain has no \"{service}\"")),
                code => Refusal::Failed(format!("Reading \"{service}\": error {code}")),
            })?;
        match found.first() {
            Some(SearchResult::Data(password)) => Ok(chromium::key(password)),
            _ => Err(Refusal::Failed(format!(
                "The Keychain has no \"{service}\""
            ))),
        }
    }

    /// The key under `service`, asked of the Keychain once a run, and not again after a refusal
    /// unless the user `asked`.
    async fn browser_key(
        state: &mut State,
        service: &'static str,
        asked: bool,
    ) -> Result<[u8; 16], Refusal> {
        if let Some(key) = state.keys.get(service) {
            return Ok(*key);
        }
        if !asked && state.refused.contains(service) {
            return Err(Refusal::Denied);
        }
        let key = blocking(move || keychain_key(service)).await;
        if matches!(key, Err(Refusal::Denied)) {
            state.refused.insert(service);
        }
        let key = key?;
        state.refused.remove(service);
        state.keys.insert(service, key);
        Ok(key)
    }

    pub async fn sync(
        app: &AppHandle,
        source: String,
        sites: Option<Vec<String>>,
        since: i64,
        asked: bool,
        url: Option<String>,
    ) -> Result<Synced, Refusal> {
        let mut state = STATE.lock().await;
        // Taken first: a change made while they are read is then brought over next time.
        let mut at = chrono::Utc::now().timestamp_millis();
        let mut cookies = if source == safari::ID {
            blocking(move || {
                safari::cookies(&safari_cookies()?, sites.as_deref()).map_err(Refusal::from)
            })
            .await?
        } else {
            let id = source.clone();
            let profile =
                blocking(move || chromium::find(&support(), &id).map_err(Refusal::from)).await?;
            let key = browser_key(&mut state, profile.browser.service, asked).await?;
            // macOS may have waited on the user for the key.
            at = chrono::Utc::now().timestamp_millis();
            blocking(move || {
                chromium::cookies(&profile, &key, sites.as_deref()).map_err(Refusal::from)
            })
            .await?
        };
        if !asked {
            let had = if state.read.contains(&source) {
                None
            } else {
                Some(held(app).await?)
            };
            cookies.retain(|cookie| {
                cookie.updated > since
                    || had.as_ref().is_some_and(|had| {
                        !had.contains(&(
                            cookie.name.clone(),
                            cookie.domain.clone(),
                            cookie.path.clone(),
                        ))
                    })
            });
        }
        let page = url
            .and_then(|url| Url::parse(&url).ok())
            .and_then(|url| url.host_str().map(|host| site(host).to_owned()));
        let reload = page.is_some_and(|page| {
            cookies
                .iter()
                .any(|cookie| cookie.http_only && site(&cookie.domain) == page)
        });
        let count = cookies.len();
        put(app, cookies).await?;
        state.read.insert(source);
        Ok(Synced {
            at,
            cookies: count,
            reload,
        })
    }

    /// Runs `ask` with the browser tabs' cookie store on the main thread, which WebKit keeps it
    /// to, and waits for what it sends.
    async fn with_store<T: Send + 'static>(
        app: &AppHandle,
        ask: impl FnOnce(Retained<WKHTTPCookieStore>, Reply<T>) + Send + 'static,
    ) -> Result<T, Refusal> {
        let id = app.state::<crate::browser::Pages>().data_store_identifier();
        let (send, receive) = oneshot::channel();
        app.run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            // SAFETY: WebKit's own constructors, on the main thread, for the nonzero id the
            // tabs' pages are made with (`startup::webview_configuration`).
            let store = unsafe {
                WKWebsiteDataStore::dataStoreForIdentifier(&NSUUID::from_bytes(id), mtm)
                    .httpCookieStore()
            };
            ask(store, Rc::new(Cell::new(Some(send))));
        })
        .map_err(|error| Refusal::Failed(error.to_string()))?;
        tokio::time::timeout(STORE, receive)
            .await
            .map_err(|_| Refusal::Failed("WebKit did not answer about its cookies".to_owned()))?
            .map_err(|error| Refusal::Failed(error.to_string()))
    }

    /// Answers `with_store` once, from whichever block WebKit calls last.
    type Reply<T> = Rc<Cell<Option<oneshot::Sender<T>>>>;

    fn answer<T>(reply: &Reply<T>, value: T) {
        if let Some(send) = reply.take() {
            drop(send.send(value));
        }
    }

    /// The name, domain and path of each cookie the tabs have.
    async fn held(app: &AppHandle) -> Result<HashSet<(String, String, String)>, Refusal> {
        with_store(app, |store, reply| {
            let done = RcBlock::new(move |cookies: std::ptr::NonNull<NSArray<NSHTTPCookie>>| {
                // SAFETY: WebKit hands the handler a live array, on the main thread.
                let cookies = unsafe { cookies.as_ref() };
                let held = cookies
                    .iter()
                    .map(|cookie| {
                        (
                            cookie.name().to_string(),
                            cookie.domain().to_string(),
                            cookie.path().to_string(),
                        )
                    })
                    .collect();
                answer(&reply, held);
            });
            // SAFETY: public API on a live store, on the main thread.
            unsafe { store.getAllCookies(&done) };
        })
        .await
    }

    /// A block for each of `count` calls, the last of which answers `reply`.
    fn counted(count: usize, reply: Reply<()>) -> RcBlock<dyn Fn()> {
        let left = Cell::new(count);
        if count == 0 {
            answer(&reply, ());
        }
        RcBlock::new(move || {
            left.set(left.get().saturating_sub(1));
            if left.get() == 0 {
                answer(&reply, ());
            }
        })
    }

    async fn put(app: &AppHandle, cookies: Vec<Cookie>) -> Result<(), Refusal> {
        with_store(app, move |store, reply| {
            let made: Vec<_> = cookies.iter().filter_map(made).collect();
            let done = counted(made.len(), reply);
            for cookie in &made {
                // SAFETY: public API on a live store and cookie, on the main thread.
                unsafe { store.setCookie_completionHandler(cookie, Some(&done)) };
            }
        })
        .await
    }

    /// `cookie` as WebKit takes it, with no expiry: it lasts until River Pilot quits, and is not
    /// WebKit's to save.
    fn made(cookie: &Cookie) -> Option<Retained<NSHTTPCookie>> {
        let text = NSString::from_str;
        // SAFETY: Foundation's own constant names and constructor. Every value is a string,
        // which each of these properties takes; "HttpOnly" and "SameSite" are the names wry
        // sets them by.
        unsafe {
            let properties: Retained<NSMutableDictionary<NSHTTPCookiePropertyKey, AnyObject>> =
                NSMutableDictionary::from_slices(
                    &[
                        NSHTTPCookieName,
                        NSHTTPCookieValue,
                        NSHTTPCookiePath,
                        NSHTTPCookieDomain,
                    ],
                    &[
                        &text(&cookie.name),
                        &text(&cookie.value),
                        &text(&cookie.path),
                        &text(&cookie.domain),
                    ],
                );
            if cookie.secure {
                properties.insert(NSHTTPCookieSecure, ns_string!("TRUE"));
            }
            if cookie.http_only {
                properties.insert(ns_string!("HttpOnly"), ns_string!("TRUE"));
            }
            if let Some(same_site) = cookie.same_site {
                properties.insert(ns_string!("SameSite"), &*text(same_site));
            }
            NSHTTPCookie::cookieWithProperties(&properties)
        }
    }

    pub async fn clear(app: &AppHandle, sites: Option<Vec<String>>) -> Result<(), Refusal> {
        let _state = STATE.lock().await;
        with_store(app, move |store, reply| {
            let held = store.clone();
            let done = RcBlock::new(move |cookies: std::ptr::NonNull<NSArray<NSHTTPCookie>>| {
                // SAFETY: as in `held`.
                let cookies = unsafe { cookies.as_ref() };
                let gone: Vec<_> = cookies
                    .iter()
                    .filter(|cookie| chosen(sites.as_deref(), &cookie.domain().to_string()))
                    .collect();
                let done = counted(gone.len(), reply.clone());
                for cookie in &gone {
                    // SAFETY: public API on a live store and cookie, on the main thread.
                    unsafe { held.deleteCookie_completionHandler(cookie, Some(&done)) };
                }
            });
            // SAFETY: public API on a live store, on the main thread.
            unsafe { store.getAllCookies(&done) };
        })
        .await
    }
}
