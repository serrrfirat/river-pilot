//! Pages built from files. An agent can keep a large artifact as files in its
//! workspace, an HTML page with the stylesheets, scripts, images and fonts it
//! links beside it, edit them with its own file tools, and publish them with
//! `create_brief` or `update_brief` `path`. River Pilot reads the page and
//! every file it links by a relative address, inlines them into one
//! self-contained page (an artifact's page has no network and no folder to load
//! them from), and saves that as the artifact's next version, so versions,
//! comments, sharing and its window work as for any other artifact.
//!
//! Only files in the page's own folder or below it are read: never through a
//! symbolic link out of it, never a Git metadata folder, never River Pilot's own
//! folders. Only an agent's own call, on a thread of this computer, may name a
//! path, and that agent can already read those files with its file tools.

use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use regex::Regex;
use serde_json::{Value, json};

use crate::{
    app::Core,
    briefs::MAX_BRIEF_BYTES,
    files,
    markdown_images::{self, ProtectedClass},
    session,
};

/// The most files one page may link, each counted once.
const MAX_FILES: usize = 400;
/// How deep stylesheets may `@import` one another.
const MAX_IMPORT_DEPTH: usize = 8;

/// A module script that loads other files by a relative address, which one
/// page can't hold: `import … from './a.js'`, `export … from '../b.js'`,
/// `import './c.js'` and `import('./d.js')`.
static RELATIVE_MODULE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\b(?:(?:import|export)\b[\w\s*{},$]*?\bfrom|import\s*\(?)\s*["'](?:\.{1,2}/|/)"#)
        .expect("module import pattern")
});

/// A page bundled from its files.
#[derive(Debug)]
pub(crate) struct Bundle {
    /// The self-contained page.
    pub html: String,
    /// The files read, relative to the page's folder, in the order first linked.
    pub files: Vec<String>,
    /// Network addresses the page links, which load nothing in an artifact.
    pub offline: Vec<String>,
    /// What else was left as it was, for the agent.
    pub notes: Vec<String>,
}

/// The folders no page may read from: River Pilot's own.
#[derive(Default)]
pub(crate) struct Guard {
    root: Option<PathBuf>,
    strict: Vec<PathBuf>,
    data: Vec<PathBuf>,
}

impl Guard {
    pub(crate) fn for_core(core: &Core) -> Self {
        let root = &core.state.root;
        let (strict, data) = session::river_pilot_protected_roots(root);
        Self {
            root: session::resolve_for_confinement(root).ok(),
            strict,
            data,
        }
    }

    /// A guard that keeps pages out of `folders`, as River Pilot's own.
    #[cfg(test)]
    pub(crate) fn denying(folders: Vec<PathBuf>) -> Self {
        Self {
            root: None,
            strict: folders,
            data: Vec::new(),
        }
    }

    fn allows(&self, path: &Path) -> bool {
        !session::has_git_metadata_component(path)
            && matches!(
                markdown_images::classify_protected(
                    path,
                    self.root.as_deref(),
                    &self.strict,
                    &self.data,
                ),
                ProtectedClass::Allowed
            )
    }
}

/// Reads the page `input.path` names, with the files it links, into
/// `input.text`, for an agent's `create_brief` or `update_brief`; an update
/// that gives no revision gets the artifact's current one, since the files are
/// what it publishes. What was read, for the agent's answer; `None` when the
/// call names no path.
pub(crate) async fn from_path(
    core: &Core,
    thread_id: &str,
    input: &mut Value,
    agent: bool,
) -> Result<Option<Value>> {
    let Some(path) = input.get("path").filter(|path| !path.is_null()) else {
        return Ok(None);
    };
    let path = path
        .as_str()
        .context("path must be the page's file name")?
        .trim()
        .to_owned();
    ensure!(agent, "Only an agent can publish a page from its files");
    ensure!(!path.is_empty(), "path is empty: name the page's HTML file");
    ensure!(
        input.get("text").is_none_or(Value::is_null),
        "Pass path or text, not both"
    );
    ensure!(
        input.get("edits").is_none_or(Value::is_null),
        "Pass path or edits, not both: change the files, then publish them again with path"
    );
    ensure!(
        core.state.config.lock().briefs.rich_html,
        "Pages from files need HTML artifacts, which are off on this computer"
    );
    let (cwd, revision) = {
        let reader = core.state.reader.lock();
        let thread = reader
            .find_thread(thread_id)?
            .context("This thread is gone")?;
        ensure!(
            thread.host == core.state.host && !thread.deleted,
            "Only a thread on this computer can publish a page from its files"
        );
        let revision = match input.get("id").and_then(Value::as_str) {
            Some(id) if input.get("revision").is_none_or(Value::is_null) => reader
                .conn
                .query_row(
                    "SELECT json_extract(body, '$.revision') FROM artifacts \
                         WHERE id=?1 AND thread_id=?2",
                    [id, thread_id],
                    |row| row.get::<_, Option<i64>>(0),
                )
                .ok()
                .flatten(),
            _ => None,
        };
        (thread.cwd, revision)
    };
    let tmpdir = river_pilot_harness::tmpdir::existing_root(
        &crate::agent::tmpdir_parent(core),
        &crate::agent::tmpdir_record(core),
    )
    .map(|root| root.join(river_pilot_harness::tmpdir::key(thread_id)));
    let entry = markdown_images::resolve_ref_path(&path, &cwd, tmpdir.as_deref());
    let guard = Guard::for_core(core);
    let bundle = tokio::task::spawn_blocking(move || bundle(&entry, &guard))
        .await
        .context("Reading the page's files")??;
    let fields = input.as_object_mut().context("Invalid brief")?;
    fields.remove("path");
    fields.insert("text".into(), Value::String(bundle.html));
    if let Some(revision) = revision {
        fields.insert("revision".into(), json!(revision));
    }
    Ok(Some(json!({
        "path": path,
        "files": bundle.files,
        "offline": bundle.offline,
        "notes": bundle.notes,
    })))
}

/// Bundles the page at `entry` (an HTML file, or a folder holding
/// `index.html`) with the files it links into one page.
pub(crate) fn bundle(entry: &Path, guard: &Guard) -> Result<Bundle> {
    let resolved = session::resolve_for_confinement(entry)
        .with_context(|| format!("There's no page at {}", entry.display()))?;
    let page = if resolved.is_dir() {
        resolved.join("index.html")
    } else {
        resolved
    };
    ensure!(
        page.is_file(),
        "There's no page at {}",
        if entry.is_dir() {
            page.display()
        } else {
            entry.display()
        }
    );
    ensure!(
        page.extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm")),
        "{} isn't an HTML page: name the page's .html file",
        page.display()
    );
    ensure!(
        guard.allows(&page),
        "River Pilot doesn't publish pages from its own folders or a Git folder"
    );
    let root = page
        .parent()
        .context("The page has no folder")?
        .to_path_buf();
    let name = page
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut bundler = Bundler {
        root: root.clone(),
        guard,
        files: Vec::new(),
        sizes: Vec::new(),
        read: HashSet::new(),
        uris: HashMap::new(),
        offline: Vec::new(),
        notes: Vec::new(),
        bytes: 0,
        deferred: Vec::new(),
    };
    let source = bundler.text(&page, &name)?;
    let html = bundler.page(&source, &root, &name)?;
    if html.len() > MAX_BRIEF_BYTES {
        bundler
            .sizes
            .sort_by_key(|(_, size)| std::cmp::Reverse(*size));
        let largest = bundler
            .sizes
            .iter()
            .take(3)
            .map(|(name, size)| format!("{name} ({})", megabytes(*size)))
            .collect::<Vec<_>>()
            .join(", ");
        bail!(
            "The page comes to {} with its files, over the {} an artifact holds. The largest: {largest}. Shrink or drop images and fonts it doesn't need.",
            megabytes(html.len()),
            megabytes(MAX_BRIEF_BYTES)
        );
    }
    Ok(Bundle {
        html,
        files: bundler.files,
        offline: bundler.offline,
        notes: bundler.notes,
    })
}

fn megabytes(bytes: usize) -> String {
    let tenths = (bytes * 10 + 1024 * 1024 / 2) / (1024 * 1024);
    format!("{}.{} MB", tenths / 10, tenths % 10)
}

/// Where one address in the page leads.
enum Link {
    /// A file in the page's folder: its resolved path, its name relative to the
    /// folder, and the fragment the address carried.
    Local(PathBuf, String, Option<String>),
    /// An address on the network.
    Network,
    /// Anything else (`data:`, `#top`, `mailto:`): left as it is.
    Other,
}

struct Bundler<'a> {
    root: PathBuf,
    guard: &'a Guard,
    files: Vec<String>,
    sizes: Vec<(String, usize)>,
    read: HashSet<PathBuf>,
    uris: HashMap<PathBuf, String>,
    offline: Vec<String>,
    notes: Vec<String>,
    bytes: usize,
    /// Classic `defer` scripts, which run once the page is parsed: placed where
    /// the body ends, in order.
    deferred: Vec<String>,
}

impl Bundler<'_> {
    fn link(&self, raw: &str, base: &Path, from: &str) -> Result<Link> {
        let address = decode_entities(raw.trim());
        let lower = address.to_ascii_lowercase();
        if address.is_empty() || address.starts_with('#') {
            return Ok(Link::Other);
        }
        if lower.starts_with("//") || lower.starts_with("http:") || lower.starts_with("https:") {
            return Ok(Link::Network);
        }
        if has_scheme(&address) {
            return Ok(Link::Other);
        }
        let (rest, fragment) = match address.split_once('#') {
            Some((rest, fragment)) => (rest, Some(fragment.to_owned())),
            None => (address.as_str(), None),
        };
        let file = rest.split_once('?').map_or(rest, |(file, _)| file);
        if file.is_empty() {
            return Ok(Link::Other);
        }
        let file = markdown_images::percent_decode_or_raw(file);
        let joined = match file.strip_prefix('/') {
            Some(under_root) => self.root.join(under_root.trim_start_matches('/')),
            None => base.join(&file),
        };
        let resolved = session::resolve_for_confinement(&joined)
            .with_context(|| format!("{from} links {raw}, which isn't there"))?;
        let Some(relative) =
            session::confinement_strip_prefix_mode(&resolved, &self.root, cfg!(windows))
        else {
            bail!(
                "{from} links {raw}, which is outside the page's folder {}. Keep the files a page links in its folder.",
                self.root.display()
            );
        };
        ensure!(
            self.guard.allows(&resolved),
            "{from} links {raw}, which River Pilot doesn't read"
        );
        ensure!(
            resolved.is_file(),
            "{from} links {raw}, but there's no such file in {}",
            self.root.display()
        );
        let name = relative
            .components()
            .map(|part| part.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/");
        Ok(Link::Local(resolved, name, fragment))
    }

    fn offline(&mut self, raw: &str) {
        let address = decode_entities(raw.trim());
        if !self.offline.contains(&address) {
            self.offline.push(address);
        }
    }

    fn note(&mut self, note: String) {
        if !self.notes.contains(&note) {
            self.notes.push(note);
        }
    }

    fn bytes(&mut self, path: &Path, name: &str) -> Result<Vec<u8>> {
        let (file, metadata) = files::open_canonical_file(path, "Page file")
            .with_context(|| format!("Reading {name}"))?;
        ensure!(metadata.is_file(), "{name} isn't a file");
        let room = MAX_BRIEF_BYTES.saturating_sub(self.bytes);
        let too_big = || {
            anyhow::anyhow!(
                "The page's files come to more than the {} an artifact holds ({name} is {}). Shrink or drop images and fonts it doesn't need.",
                megabytes(MAX_BRIEF_BYTES),
                megabytes(usize::try_from(metadata.len()).unwrap_or(usize::MAX))
            )
        };
        if metadata.len() > room as u64 {
            return Err(too_big());
        }
        let mut bytes = Vec::new();
        file.take(room as u64 + 1)
            .read_to_end(&mut bytes)
            .with_context(|| format!("Reading {name}"))?;
        if bytes.len() > room {
            return Err(too_big());
        }
        if self.read.insert(path.to_path_buf()) {
            self.bytes += bytes.len();
            self.files.push(name.to_owned());
            self.sizes.push((name.to_owned(), bytes.len()));
            ensure!(
                self.files.len() <= MAX_FILES,
                "The page links more than {MAX_FILES} files"
            );
        }
        Ok(bytes)
    }

    fn text(&mut self, path: &Path, name: &str) -> Result<String> {
        let bytes = self.bytes(path, name)?;
        let text =
            String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("{name} isn't UTF-8 text"))?;
        Ok(text
            .strip_prefix('\u{feff}')
            .map(str::to_owned)
            .unwrap_or(text))
    }

    /// The `data:` address that holds the file at `path`.
    fn uri(&mut self, path: &Path, name: &str, fragment: Option<&str>) -> Result<String> {
        let uri = match self.uris.get(path) {
            Some(uri) => uri.clone(),
            None => {
                let bytes = self.bytes(path, name)?;
                let uri = format!("data:{};base64,{}", mime(path), STANDARD.encode(bytes));
                self.uris.insert(path.to_path_buf(), uri.clone());
                uri
            }
        };
        // A fragment names a part of an SVG (a sprite's symbol); elsewhere it
        // means nothing inside a `data:` address.
        Ok(match fragment {
            Some(fragment) if mime(path) == "image/svg+xml" && !fragment.is_empty() => {
                format!("{uri}#{fragment}")
            }
            _ => uri,
        })
    }

    /// The address `raw` rewritten to hold its file, if it names one.
    fn inline_address(&mut self, raw: &str, base: &Path, from: &str) -> Result<Option<String>> {
        match self.link(raw, base, from)? {
            Link::Local(path, name, fragment) => {
                Ok(Some(self.uri(&path, &name, fragment.as_deref())?))
            }
            Link::Network => {
                self.offline(raw);
                Ok(None)
            }
            Link::Other => Ok(None),
        }
    }

    fn page(&mut self, html: &str, dir: &Path, from: &str) -> Result<String> {
        let mut out = String::with_capacity(html.len());
        let mut copied = 0;
        let mut at = 0;
        let mut body_closed = false;
        while let Some(offset) = html[at..].find('<') {
            let start = at + offset;
            let rest = &html[start..];
            if rest.starts_with("<!--") {
                at = rest.find("-->").map_or(html.len(), |end| start + end + 3);
                continue;
            }
            if rest.starts_with("<!") || rest.starts_with("<?") {
                at = rest.find('>').map_or(html.len(), |end| start + end + 1);
                continue;
            }
            if let Some(closing) = rest.strip_prefix("</") {
                if !body_closed && is_tag(closing, "body") {
                    body_closed = true;
                    if !self.deferred.is_empty() {
                        out.push_str(&html[copied..start]);
                        out.push_str(&self.deferred.concat());
                        copied = start;
                    }
                }
                at = rest.find('>').map_or(html.len(), |end| start + end + 1);
                continue;
            }
            if !rest[1..].starts_with(|c: char| c.is_ascii_alphabetic()) {
                at = start + 1;
                continue;
            }
            let Some(tag) = Tag::parse(html, start) else {
                break;
            };
            let mut next = tag.end;
            let replacement = match tag.name.as_str() {
                "script" => {
                    let (content_end, after) = raw_text_end(html, tag.end, "script");
                    next = after;
                    self.script(&tag, &html[tag.end..content_end], dir, from)?
                }
                "style" => {
                    let (content_end, after) = raw_text_end(html, tag.end, "style");
                    next = after;
                    let css =
                        self.css(&html[tag.end..content_end], dir, from, 0, &mut Vec::new())?;
                    Some(format!(
                        "{}{}{}",
                        &html[start..tag.end],
                        escape_end_tag(&css, "style"),
                        &html[content_end..after]
                    ))
                }
                "textarea" | "title" | "xmp" | "noscript" | "plaintext" => {
                    next = raw_text_end(html, tag.end, &tag.name).1;
                    None
                }
                "link" => self.link_tag(&tag, html, dir, from)?,
                "iframe" | "frame" => {
                    if let Some(src) = tag.value("src") {
                        self.note(format!(
                            "Not bundled: the frame of {src} (an artifact's page can't hold frames)"
                        ));
                    }
                    None
                }
                _ => self.attributes(&tag, html, dir, from)?,
            };
            if let Some(replacement) = replacement {
                out.push_str(&html[copied..start]);
                out.push_str(&replacement);
                copied = next;
            }
            at = next;
        }
        out.push_str(&html[copied..]);
        if !body_closed && !self.deferred.is_empty() {
            out.push_str(&self.deferred.concat());
        }
        Ok(out)
    }

    fn script(
        &mut self,
        tag: &Tag,
        inline: &str,
        dir: &Path,
        from: &str,
    ) -> Result<Option<String>> {
        let module = tag
            .value("type")
            .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("module"));
        let Some(src) = tag.value("src") else {
            if module && RELATIVE_MODULE.is_match(inline) {
                bail!(module_error(from));
            }
            return Ok(None);
        };
        let (path, name) = match self.link(src, dir, from)? {
            Link::Local(path, name, _) => (path, name),
            Link::Network => {
                self.offline(src);
                return Ok(None);
            }
            Link::Other => return Ok(None),
        };
        let code = self.text(&path, &name)?;
        if module && RELATIVE_MODULE.is_match(&code) {
            bail!(module_error(&name));
        }
        let kept = tag.rebuild_without(&[
            "src",
            "defer",
            "async",
            "integrity",
            "crossorigin",
            "referrerpolicy",
            "fetchpriority",
        ]);
        let element = format!("{kept}{}</script>", escape_end_tag(&code, "script"));
        if !module && tag.has("defer") && !tag.has("async") {
            self.deferred.push(element);
            return Ok(Some(String::new()));
        }
        Ok(Some(element))
    }

    fn link_tag(
        &mut self,
        tag: &Tag,
        html: &str,
        dir: &Path,
        from: &str,
    ) -> Result<Option<String>> {
        let rel = tag.value("rel").unwrap_or("").to_ascii_lowercase();
        let rels: Vec<&str> = rel.split_ascii_whitespace().collect();
        let Some(href) = tag.value("href") else {
            return Ok(None);
        };
        if rels.contains(&"stylesheet") {
            let (path, name) = match self.link(href, dir, from)? {
                Link::Local(path, name, _) => (path, name),
                Link::Network => {
                    self.offline(href);
                    return Ok(None);
                }
                Link::Other => return Ok(None),
            };
            let source = self.text(&path, &name)?;
            let base = path.parent().unwrap_or(dir).to_path_buf();
            let mut stack = vec![path];
            let css = self.css(&source, &base, &name, 0, &mut stack)?;
            let media = tag
                .attrs
                .iter()
                .find(|attr| attr.name == "media")
                .map(|attr| format!(" {}", &html[attr.span.clone()]))
                .unwrap_or_default();
            return Ok(Some(format!(
                "<style{media}>\n{}\n</style>",
                escape_end_tag(&css, "style")
            )));
        }
        if rels
            .iter()
            .any(|rel| matches!(*rel, "preload" | "prefetch" | "modulepreload"))
        {
            // The file is in the page already, or loads nothing offline.
            return Ok(match self.link(href, dir, from)? {
                Link::Local(..) => Some(String::new()),
                _ => None,
            });
        }
        if rels.iter().any(|rel| rel.contains("icon"))
            && let Some(uri) = self.inline_address(href, dir, from)?
        {
            return Ok(Some(tag.rebuild(html, &[("href", uri)])));
        }
        Ok(None)
    }

    /// Images, media and inline styles on any other element.
    fn attributes(
        &mut self,
        tag: &Tag,
        html: &str,
        dir: &Path,
        from: &str,
    ) -> Result<Option<String>> {
        let mut changes: Vec<(&str, String)> = Vec::new();
        let media = matches!(
            tag.name.as_str(),
            "img" | "source" | "video" | "audio" | "track" | "input" | "embed" | "image"
        );
        for attr in &tag.attrs {
            let Some(value) = attr.value.as_deref() else {
                continue;
            };
            let changed = match (attr.name.as_str(), media) {
                ("src" | "poster", true) | ("href" | "xlink:href", true) => {
                    self.inline_address(value, dir, from)?
                }
                ("srcset", true) => self.srcset(value, dir, from)?,
                ("style", _) => {
                    let value = decode_entities(value);
                    let css = self.css(&value, dir, from, 0, &mut Vec::new())?;
                    (css != value).then_some(css)
                }
                _ => None,
            };
            if let Some(changed) = changed {
                changes.push((attr.name.as_str(), changed));
            }
        }
        Ok((!changes.is_empty()).then(|| tag.rebuild(html, &changes)))
    }

    fn srcset(&mut self, value: &str, dir: &Path, from: &str) -> Result<Option<String>> {
        let mut changed = false;
        let mut candidates = Vec::new();
        for candidate in value.split(',') {
            let candidate = candidate.trim();
            let (address, descriptor) = candidate
                .split_once(char::is_whitespace)
                .map_or((candidate, ""), |(address, descriptor)| {
                    (address, descriptor.trim())
                });
            match self.inline_address(address, dir, from)? {
                Some(uri) => {
                    changed = true;
                    candidates.push(format!("{uri} {descriptor}").trim_end().to_owned());
                }
                None => candidates.push(candidate.to_owned()),
            }
        }
        Ok(changed.then(|| candidates.join(", ")))
    }

    /// A stylesheet with the files its `url()`s and `@import`s name inlined.
    fn css(
        &mut self,
        css: &str,
        dir: &Path,
        from: &str,
        depth: usize,
        stack: &mut Vec<PathBuf>,
    ) -> Result<String> {
        let bytes = css.as_bytes();
        let mut out = String::with_capacity(css.len());
        let mut copied = 0;
        let mut at = 0;
        while at < bytes.len() {
            match bytes[at] {
                b'/' if bytes.get(at + 1) == Some(&b'*') => {
                    at = css[at + 2..]
                        .find("*/")
                        .map_or(bytes.len(), |end| at + 2 + end + 2);
                }
                quote @ (b'"' | b'\'') => at = string_end(bytes, at, quote),
                b'@' if starts_with_ignore_case(&css[at..], "@import") => {
                    let Some((target, end)) = import_target(css, at + "@import".len()) else {
                        at += 1;
                        continue;
                    };
                    let conditions = css[target.1..end].trim().trim_end_matches(';').trim();
                    let after = (end + 1).min(css.len());
                    let (path, name) = match self.link(&target.0, dir, from)? {
                        Link::Local(path, name, _) => (path, name),
                        Link::Network => {
                            self.offline(&target.0);
                            at = after;
                            continue;
                        }
                        Link::Other => {
                            at = after;
                            continue;
                        }
                    };
                    ensure!(
                        !stack.contains(&path),
                        "{name} imports itself through @import"
                    );
                    ensure!(
                        depth < MAX_IMPORT_DEPTH,
                        "{from} nests @import more than {MAX_IMPORT_DEPTH} deep"
                    );
                    let source = self.text(&path, &name)?;
                    let base = path.parent().unwrap_or(dir).to_path_buf();
                    stack.push(path);
                    let inlined = self.css(&source, &base, &name, depth + 1, stack)?;
                    stack.pop();
                    out.push_str(&css[copied..at]);
                    if conditions.is_empty() {
                        out.push_str(&inlined);
                    } else {
                        out.push_str(&format!("@media {conditions} {{\n{inlined}\n}}"));
                    }
                    copied = after;
                    at = after;
                }
                b'u' | b'U'
                    if starts_with_ignore_case(&css[at..], "url(")
                        && (at == 0 || !is_ident_byte(bytes[at - 1])) =>
                {
                    let Some((address, end)) = url_value(css, at + "url(".len()) else {
                        at += 1;
                        continue;
                    };
                    if let Some(uri) = self.inline_address(&address, dir, from)? {
                        out.push_str(&css[copied..at]);
                        out.push_str(&format!("url({uri})"));
                        copied = end;
                    }
                    at = end;
                }
                _ => at += 1,
            }
        }
        out.push_str(&css[copied..]);
        Ok(out)
    }
}

fn module_error(name: &str) -> String {
    format!(
        "{name} loads other files as a module (import … from './…'), which can't be bundled into one page. Use classic scripts, or build the modules into one script first."
    )
}

/// One attribute of a start tag.
struct Attr {
    name: String,
    value: Option<String>,
    quote: Option<char>,
    /// Where the whole attribute (name, `=`, value) sits in the page.
    span: std::ops::Range<usize>,
}

/// A start tag.
struct Tag {
    name: String,
    attrs: Vec<Attr>,
    /// Where the tag starts and where it ends, past its `>`.
    start: usize,
    end: usize,
    name_end: usize,
    self_closing: bool,
}

impl Tag {
    fn parse(html: &str, start: usize) -> Option<Self> {
        let bytes = html.as_bytes();
        let mut at = start + 1;
        while at < bytes.len()
            && !bytes[at].is_ascii_whitespace()
            && !matches!(bytes[at], b'/' | b'>')
        {
            at += 1;
        }
        let name = html[start + 1..at].to_ascii_lowercase();
        let name_end = at;
        let mut attrs = Vec::new();
        loop {
            while at < bytes.len()
                && (bytes[at].is_ascii_whitespace()
                    || (bytes[at] == b'/' && bytes.get(at + 1) != Some(&b'>')))
            {
                at += 1;
            }
            match bytes.get(at)? {
                b'>' => {
                    return Some(Self {
                        name,
                        attrs,
                        start,
                        end: at + 1,
                        name_end,
                        self_closing: false,
                    });
                }
                b'/' => {
                    return Some(Self {
                        name,
                        attrs,
                        start,
                        end: at + 2,
                        name_end,
                        self_closing: true,
                    });
                }
                _ => {}
            }
            let attr_start = at;
            at += 1;
            while at < bytes.len()
                && !bytes[at].is_ascii_whitespace()
                && !matches!(bytes[at], b'/' | b'>' | b'=')
            {
                at += 1;
            }
            let attr_name = html[attr_start..at].to_ascii_lowercase();
            let mut value_at = at;
            while value_at < bytes.len() && bytes[value_at].is_ascii_whitespace() {
                value_at += 1;
            }
            if bytes.get(value_at) != Some(&b'=') {
                attrs.push(Attr {
                    name: attr_name,
                    value: None,
                    quote: None,
                    span: attr_start..at,
                });
                continue;
            }
            at = value_at + 1;
            while at < bytes.len() && bytes[at].is_ascii_whitespace() {
                at += 1;
            }
            let (value, quote) = match bytes.get(at)? {
                quote @ (b'"' | b'\'') => {
                    let close = html[at + 1..].find(*quote as char)? + at + 1;
                    let value = html[at + 1..close].to_owned();
                    let quote = Some(*quote as char);
                    at = close + 1;
                    (value, quote)
                }
                _ => {
                    let value_start = at;
                    while at < bytes.len() && !bytes[at].is_ascii_whitespace() && bytes[at] != b'>'
                    {
                        at += 1;
                    }
                    (html[value_start..at].to_owned(), None)
                }
            };
            attrs.push(Attr {
                name: attr_name,
                value: Some(value),
                quote,
                span: attr_start..at,
            });
        }
    }

    fn value(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|attr| attr.name == name)
            .and_then(|attr| attr.value.as_deref())
    }

    fn has(&self, name: &str) -> bool {
        self.attrs.iter().any(|attr| attr.name == name)
    }

    /// The start tag with `changes` made to its attribute values.
    fn rebuild(&self, html: &str, changes: &[(&str, String)]) -> String {
        let mut out = html[self.start..self.name_end].to_owned();
        for attr in &self.attrs {
            out.push(' ');
            match changes.iter().find(|(name, _)| *name == attr.name) {
                Some((_, value)) => {
                    let quote = attr.quote.unwrap_or('"');
                    let value = if quote == '"' {
                        value.replace('"', "&quot;")
                    } else {
                        value.replace('\'', "&#39;")
                    };
                    let name = &html[attr.span.start..attr.span.start + attr.name.len()];
                    out.push_str(&format!("{name}={quote}{value}{quote}"));
                }
                None => out.push_str(&html[attr.span.clone()]),
            }
        }
        out.push_str(if self.self_closing { " />" } else { ">" });
        out
    }

    /// The start tag without the attributes `names`.
    fn rebuild_without(&self, names: &[&str]) -> String {
        let mut out = format!("<{}", self.name);
        for attr in &self.attrs {
            if names.contains(&attr.name.as_str()) {
                continue;
            }
            out.push(' ');
            out.push_str(&attr.name);
            if let Some(value) = &attr.value {
                let quote = attr.quote.unwrap_or('"');
                out.push_str(&format!("={quote}{value}{quote}"));
            }
        }
        out.push('>');
        out
    }
}

/// Where a raw text element's content ends (at its end tag) and where the end
/// tag ends; both at the page's end when it has none.
fn raw_text_end(html: &str, from: usize, name: &str) -> (usize, usize) {
    let mut at = from;
    while let Some(offset) = html[at..].find("</") {
        let start = at + offset;
        if is_tag(&html[start + 2..], name) {
            let end = html[start..]
                .find('>')
                .map_or(html.len(), |end| start + end + 1);
            return (start, end);
        }
        at = start + 2;
    }
    (html.len(), html.len())
}

/// Whether `rest` starts with the tag name `name` and nothing more of a name.
fn is_tag(rest: &str, name: &str) -> bool {
    starts_with_ignore_case(rest, name)
        && rest[name.len()..]
            .bytes()
            .next()
            .is_none_or(|byte| byte.is_ascii_whitespace() || matches!(byte, b'/' | b'>'))
}

/// `text` safe inside a `<name>` element: its own end tag can't close it early.
fn escape_end_tag(text: &str, name: &str) -> String {
    let needle = format!("</{name}");
    let lower = text.to_ascii_lowercase();
    if !lower.contains(&needle) {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len() + 8);
    let mut copied = 0;
    for (index, _) in lower.match_indices(&needle) {
        out.push_str(&text[copied..index]);
        out.push_str("<\\/");
        copied = index + 2;
    }
    out.push_str(&text[copied..]);
    out
}

fn starts_with_ignore_case(text: &str, prefix: &str) -> bool {
    text.get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn is_ident_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_') || byte >= 0x80
}

/// Past the CSS string that opens at `at` with `quote`.
fn string_end(bytes: &[u8], at: usize, quote: u8) -> usize {
    let mut index = at + 1;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index += 2,
            byte if byte == quote => return index + 1,
            b'\n' => return index,
            _ => index += 1,
        }
    }
    bytes.len()
}

/// The address an `@import` names, with where it ends in `css`, and where the
/// rule's `;` is.
fn import_target(css: &str, from: usize) -> Option<((String, usize), usize)> {
    let bytes = css.as_bytes();
    let mut at = from;
    while at < bytes.len() && bytes[at].is_ascii_whitespace() {
        at += 1;
    }
    let (address, after) = match bytes.get(at)? {
        quote @ (b'"' | b'\'') => {
            let end = string_end(bytes, at, *quote);
            (css.get(at + 1..end.saturating_sub(1))?.to_owned(), end)
        }
        _ if starts_with_ignore_case(&css[at..], "url(") => url_value(css, at + "url(".len())?,
        _ => return None,
    };
    let mut end = after;
    while end < bytes.len() && bytes[end] != b';' {
        match bytes[end] {
            quote @ (b'"' | b'\'') => end = string_end(bytes, end, quote),
            b'{' | b'}' => return None,
            _ => end += 1,
        }
    }
    Some(((address, after), end.min(bytes.len())))
}

/// The address inside `url(…)` whose value starts at `from`, and where the
/// `)` ends.
fn url_value(css: &str, from: usize) -> Option<(String, usize)> {
    let bytes = css.as_bytes();
    let mut at = from;
    while at < bytes.len() && bytes[at].is_ascii_whitespace() {
        at += 1;
    }
    let (address, mut end) = match bytes.get(at)? {
        quote @ (b'"' | b'\'') => {
            let end = string_end(bytes, at, *quote);
            (css.get(at + 1..end.saturating_sub(1))?.to_owned(), end)
        }
        _ => {
            let close = css[at..].find(')')? + at;
            (css[at..close].trim().to_owned(), close)
        }
    };
    while end < bytes.len() && bytes[end].is_ascii_whitespace() {
        end += 1;
    }
    (bytes.get(end) == Some(&b')')).then(|| (address, end + 1))
}

/// Whether `address` starts with a URL scheme (`data:`, `mailto:`).
fn has_scheme(address: &str) -> bool {
    let Some((scheme, _)) = address.split_once(':') else {
        return false;
    };
    let mut chars = scheme.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
}

/// The few character references an address in an attribute carries.
fn decode_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_owned();
    }
    text.replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn mime(path: &Path) -> &'static str {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match extension.as_str() {
        "css" => "text/css",
        "js" | "mjs" | "cjs" => "text/javascript",
        "json" => "application/json",
        "html" | "htm" => "text/html",
        "txt" => "text/plain",
        "vtt" => "text/vtt",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" => "audio/mp4",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}
