//! Opening an artifact's page in the user's own browser. The window hands
//! over the page as Download saves it: a static page that runs no script and
//! loads nothing from outside the file. River Pilot writes it to a new file in
//! the system's temporary folder, readable only by the user and named so no
//! one else can have made it first, and the system opens it.

use std::io::Write;

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{app::Core, briefs::MAX_BRIEF_BYTES};

/// The most of a title a file name keeps.
const MAX_NAME: usize = 60;

/// Writes `html`, the page of artifact `id` titled `title`, to a file of its
/// own and opens it in the user's browser.
pub fn open(core: &Core, id: &str, title: &str, html: &str) -> Result<Value> {
    ensure!(!html.trim().is_empty(), "There is no page to open");
    ensure!(
        html.len() <= 2 * MAX_BRIEF_BYTES,
        "The page is too large to open"
    );
    let mut file = tempfile::Builder::new()
        .prefix(&format!("{}-", page_name(id, title)))
        .suffix(".html")
        .tempfile()
        .context("Making a file for the page")?;
    file.write_all(html.as_bytes())
        .context("Writing the page")?;
    // The browser reads it after this returns; the system clears its
    // temporary folder in time.
    let (_, path) = file.keep().context("Keeping the page")?;
    core.platform.open_path(&path)?;
    Ok(json!({}))
}

/// What artifact `id`'s page is named: its title, then a short hash of its
/// id, so the browser's tab and history say which artifact it was.
fn page_name(id: &str, title: &str) -> String {
    let slug: String = title
        .to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .chars()
        .take(MAX_NAME)
        .collect();
    let hash = hex::encode(&Sha256::digest(id.as_bytes())[..6]);
    if slug.is_empty() {
        format!("artifact-{hash}")
    } else {
        format!("{slug}-{hash}")
    }
}

#[cfg(test)]
mod tests {
    use super::page_name;

    #[test]
    fn a_page_is_named_by_its_title_and_its_artifact() {
        let name = page_name("brief-1", "Q1 roadmap: one-pager / draft");
        assert!(name.starts_with("q1-roadmap-one-pager-draft-"), "{name}");
        // Another artifact with the same title is told apart.
        assert_ne!(name, page_name("brief-2", "Q1 roadmap: one-pager / draft"));
        assert_eq!(name, page_name("brief-1", "Q1 roadmap: one-pager / draft"));
        // Nothing in a title leads out of the folder.
        let odd = page_name("brief-3", "../../etc/passwd");
        assert!(!odd.contains('/') && !odd.contains(".."), "{odd}");
        assert!(page_name("brief-4", "///").starts_with("artifact-"));
    }
}
