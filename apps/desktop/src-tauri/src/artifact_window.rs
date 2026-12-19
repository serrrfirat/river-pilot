//! An artifact in a window of its own (docs/interactive-pages.md, "Its own
//! window"): River Pilot's own page `artifact.html`, which shows one artifact
//! as its owner keeps it, live, beside the main window. It is the app's page,
//! as the main window's is, so it calls River Pilot as that one does and its
//! previews load from the same `river-pilot-page:` sessions; a browser tab's
//! page (`browser.rs`) is neither.
//!
//! The window is made as the main one is: the same plugins' scripts, the same
//! web storage (so the theme, the page grants and the cached artifacts are the
//! main window's), the same navigation rule and preview bridge. It closes as
//! any window does, where the main window hides.

use std::path::PathBuf;

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tracing::error;

use crate::browser::WindowScripts;

const PREFIX: &str = "artifact-";

/// Whether the window labelled `label` is an artifact's own.
pub fn is_artifact(label: &str) -> bool {
    label.starts_with(PREFIX)
}

/// Whether the window labelled `label` shows River Pilot's own page: the main
/// window or an artifact's.
pub fn is_app_window(label: &str) -> bool {
    label == "main" || is_artifact(label)
}

/// An id the window names, held to what a label and an address allow: an
/// artifact's or a thread's id is a UUID.
fn checked<'a>(id: &'a str, what: &str) -> Result<&'a str, String> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return Err(format!("{id:?} is not {what} id"));
    }
    Ok(id)
}

/// The label of artifact `id`'s window: one window per artifact.
fn label(id: &str) -> Result<String, String> {
    Ok(format!("{PREFIX}{}", checked(id, "an artifact")?))
}

/// What an artifact's window is made with, kept from the main window's.
pub struct Windows {
    scripts: WindowScripts,
    /// The main window's web view folder, so both share their web storage.
    data_directory: PathBuf,
    /// The main window's `WKWebsiteDataStore`, `None` where it has a temporary one.
    #[cfg(target_os = "macos")]
    store: Option<uuid::Uuid>,
}

impl Windows {
    pub fn new(
        scripts: WindowScripts,
        data_directory: PathBuf,
        #[cfg(target_os = "macos")] store: Option<uuid::Uuid>,
    ) -> Self {
        Self {
            scripts,
            data_directory,
            #[cfg(target_os = "macos")]
            store,
        }
    }
}

/// The artifact window open and in front, if one is: where the menu bar's
/// actions go.
#[cfg(target_os = "macos")]
pub fn focused(app: &AppHandle) -> Option<WebviewWindow> {
    app.webview_windows()
        .into_iter()
        .find(|(label, window)| is_artifact(label) && window.is_focused().unwrap_or(false))
        .map(|(_, window)| window)
}

/// Opens artifact `artifact_id` of thread `thread_id` (titled `thread_title`,
/// on `host`, absent for this machine) in a window of its own, titled `title`,
/// or brings forward the one it has. `dark` is the window's mode, so the
/// window opens in the colour its page will paint.
#[tauri::command]
pub async fn open_artifact_window(
    app: AppHandle,
    thread_id: String,
    artifact_id: String,
    host: Option<String>,
    title: String,
    thread_title: Option<String>,
    dark: bool,
) -> Result<(), String> {
    let label = label(&artifact_id)?;
    let thread_id = checked(&thread_id, "a thread")?;
    if let Some(window) = app.get_webview_window(&label) {
        return bring_forward(&window);
    }
    let windows = app
        .try_state::<Windows>()
        .ok_or("River Pilot has not finished starting")?;
    let title = title.trim();
    let title = if title.is_empty() { "Artifact" } else { title };
    let shade = if dark { 28 } else { 255 };
    let address = address(
        thread_id,
        &artifact_id,
        host.as_deref(),
        thread_title.as_deref(),
    )?;
    let builder = windows.scripts.add(
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(address.into()))
            .title(title)
            .inner_size(980.0, 760.0)
            .min_inner_size(420.0, 320.0)
            .center()
            .background_color(tauri::window::Color(shade, shade, shade, 255))
            .disable_drag_drop_handler()
            .data_directory(windows.data_directory.clone())
            .on_navigation(crate::page_preview::allow_main_navigation),
    );
    // On macOS the page's own bar holds the title, beside the traffic lights.
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .accept_first_mouse(true)
        .with_webview_configuration(
            macos::configuration(&app, windows.store)
                .await?
                .into_inner(),
        );
    #[cfg(target_os = "windows")]
    let builder = builder
        .initialization_script_for_all_frames(crate::page_preview::local_storage_shim_script());
    let window = builder.build().map_err(|error| error.to_string())?;
    #[cfg(target_os = "macos")]
    if let Err(error) = crate::startup::suppress_writing_tools_affordance(&window) {
        error!(
            error = %format!("{error:#}"),
            "macOS Writing Tools affordance suppression unavailable in an artifact window"
        );
    }
    #[cfg(target_os = "linux")]
    {
        if let Err(error) = crate::platform::sync_linux_webview_fonts(&window) {
            error!(error = %format!("{error:#}"), "Linux webview font sync unavailable in an artifact window");
        }
        if let Err(error) = crate::linux_resize::install(&window) {
            error!(error = %format!("{error:#}"), "Linux webview resize resync unavailable in an artifact window");
        }
        if let Err(error) = crate::page_preview::install_linux(&window) {
            error!(error = %format!("{error:#}"), "an artifact window's page links and selection go unheard");
        }
        if let Err(error) = crate::file_dialog::install_linux_file_chooser(&window) {
            error!(error = %format!("{error:#}"), "Linux portal file chooser unavailable in an artifact window");
        }
    }
    Ok(())
}

/// The longest thread title the page's address carries: the bar shows less.
const MAX_THREAD_TITLE: usize = 200;

/// The page's address: `artifact.html` with what it shows in its query.
fn address(
    thread_id: &str,
    artifact_id: &str,
    host: Option<&str>,
    thread_title: Option<&str>,
) -> Result<String, String> {
    let mut url =
        tauri::Url::parse("tauri://localhost/artifact.html").map_err(|error| error.to_string())?;
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("thread", thread_id);
        query.append_pair("artifact", artifact_id);
        if let Some(host) = host.filter(|host| !host.is_empty()) {
            query.append_pair("host", host);
        }
        if let Some(title) = thread_title
            .map(str::trim)
            .filter(|title| !title.is_empty())
        {
            let title: String = title.chars().take(MAX_THREAD_TITLE).collect();
            query.append_pair("from", &title);
        }
    }
    Ok(format!("artifact.html?{}", url.query().unwrap_or_default()))
}

fn bring_forward(window: &WebviewWindow) -> Result<(), String> {
    if window.is_minimized().unwrap_or(false) {
        window.unminimize().map_err(|error| error.to_string())?;
    }
    window.show().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())
}

/// Brings the main window forward at thread `thread_id`, as a link to it
/// opened from outside would.
#[tauri::command]
pub fn show_artifact_thread(app: AppHandle, thread_id: String) -> Result<(), String> {
    let thread_id = checked(&thread_id, "a thread")?;
    let scheme = river_pilot_core::flavor::current().installer.url_scheme;
    crate::links::open(&app, &format!("{scheme}://thread/{thread_id}"));
    Ok(())
}

#[cfg(target_os = "macos")]
mod macos {
    use objc2::rc::Retained;
    use objc2_web_kit::WKWebViewConfiguration;
    use tauri::AppHandle;
    use uuid::Uuid;

    pub struct MainThreadConfig(Retained<WKWebViewConfiguration>);

    // SAFETY: Made on the main thread and handed straight to Tauri's
    // `WebviewWindowBuilder::with_webview_configuration`, which keeps it in
    // `WebviewAttributes` (already `Send`) and passes it back to the main
    // thread to make the `WKWebView`, as a browser tab's is (`browser.rs`).
    unsafe impl Send for MainThreadConfig {}

    impl MainThreadConfig {
        pub fn into_inner(self) -> Retained<WKWebViewConfiguration> {
            self.0
        }
    }

    /// The main window's `WKWebViewConfiguration`, made again on the main thread:
    /// its data store `store`, Writing Tools off, and the preview bridge.
    pub async fn configuration(
        app: &AppHandle,
        store: Option<Uuid>,
    ) -> Result<MainThreadConfig, String> {
        let (send, receive) = tokio::sync::oneshot::channel();
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let result = crate::startup::webview_configuration(store)
                .and_then(|config| {
                    crate::page_preview::install_macos(&config, handle)?;
                    Ok(config)
                })
                .map(MainThreadConfig)
                .map_err(|error| format!("{error:#}"));
            drop(send.send(result));
        })
        .map_err(|error| error.to_string())?;
        receive.await.map_err(|error| error.to_string())?
    }
}

#[cfg(test)]
mod tests {
    use super::{address, is_app_window, is_artifact, label};

    #[test]
    fn the_page_is_told_what_to_show_in_its_query() {
        assert_eq!(
            address("t-1", "a-2", None, None).as_deref(),
            Ok("artifact.html?thread=t-1&artifact=a-2")
        );
        assert_eq!(
            address("t-1", "a-2", Some("peer &id=x"), Some(" Fix #12 & ship ")).as_deref(),
            Ok("artifact.html?thread=t-1&artifact=a-2&host=peer+%26id%3Dx&from=Fix+%2312+%26+ship")
        );
        assert_eq!(
            address("t-1", "a-2", Some(""), Some("  ")).as_deref(),
            Ok("artifact.html?thread=t-1&artifact=a-2")
        );
        let long = "é".repeat(300);
        let made = address("t-1", "a-2", None, Some(&long)).unwrap();
        assert_eq!(made.matches("%C3%A9").count(), super::MAX_THREAD_TITLE);
    }

    #[test]
    fn an_artifact_id_is_held_to_a_window_label() {
        assert_eq!(
            label("3f2a9b1c-0d4e-4f5a-8b6c-7d8e9f0a1b2c").as_deref(),
            Ok("artifact-3f2a9b1c-0d4e-4f5a-8b6c-7d8e9f0a1b2c")
        );
        for id in ["", "a/b", "a b", "../x", "x?y=1", "a&b", &"a".repeat(65)] {
            assert!(label(id).is_err(), "{id}");
        }
    }

    #[test]
    fn only_the_main_and_artifact_windows_show_the_apps_page() {
        assert!(is_app_window("main"));
        assert!(is_app_window("artifact-3f2a"));
        assert!(is_artifact("artifact-3f2a"));
        assert!(!is_artifact("main"));
        assert!(!is_app_window("browser-3f2a"));
        assert!(!is_app_window("mainly"));
    }
}
