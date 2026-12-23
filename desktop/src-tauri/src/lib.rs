//! Agent Desk desktop shell.
//!
//! Loads the hub (overridable via AGENT_DESK_URL) in a
//! main window plus detached thread windows and forwards Finder drag & drop to the page as DOM CustomEvents carrying
//! the files' absolute paths. A local hub not yet running is started (and starts the runner) from
//! this repository; both keep running after the app quits, for phones and running agents.

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
mod message_links;
mod dropped_images;
mod thread_windows;
#[cfg(all(feature = "native-window-tests", target_os = "macos"))]
pub mod window_smoke;
use dropped_images::DroppedImages;
#[cfg(target_os = "macos")]
mod navigation;

use tauri::Manager;
use url::Url;

#[cfg(target_os = "macos")]
mod notify;
mod hub_startup;
use hub_startup::{repo_dir, DesktopHub};

/// Shows an OS notification; a click opens `task`'s thread.
#[tauri::command]
fn desk_notify(id: String, title: String, body: String, task: Option<String>) {
    #[cfg(target_os = "macos")]
    notify::post(&id, &title, &body, task.as_deref());
    #[cfg(not(target_os = "macos"))]
    let _ = (id, title, body, task);
}

/// Asks the OS for permission to notify (a prompt the first time); whether it is given.
#[tauri::command]
async fn desk_notify_permission() -> bool {
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(notify::authorize).await.unwrap_or(false);
    #[cfg(not(target_os = "macos"))]
    false
}

#[derive(Default)]
struct PendingMessage(Mutex<Option<String>>);

#[tauri::command]
fn desk_message_take(window: tauri::WebviewWindow, pending: tauri::State<'_, PendingMessage>,
    windows: tauri::State<'_, thread_windows::ThreadWindows>) -> Option<String> {
    if window.label() != "main" || windows.images(&window).is_err() { return None; }
    pending.0.lock().ok()?.take()
}

#[tauri::command]
async fn desk_take_dropped_image(id: String, window: tauri::WebviewWindow,
    windows: tauri::State<'_, thread_windows::ThreadWindows>) -> Result<tauri::ipc::Response, String> {
    let images = windows.images(&window)?;
    tauri::async_runtime::spawn_blocking(move || images.take(&id).map(tauri::ipc::Response::new))
        .await.map_err(|error| error.to_string())?
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port_or_known_default() == b.port_or_known_default()
}

/// Runs on every page load, including the local connection page.
fn init_script(hub: &Url) -> String {
    let hub_json = serde_json::to_string(hub.as_str()).unwrap();
    let navigation = include_str!("navigation.js");
    format!(
        "{navigation}\nwindow.__AGENT_DESK_APP__ = true;\n\
         window.__AGENT_DESK_HUB_URL__ = {hub_json};\n\
         window.dispatchEvent(new Event('desk-app'));\n\
         document.addEventListener('DOMContentLoaded', function () {{ window.dispatchEvent(new Event('desk-app')); }});"
    )
}

fn drag_js(over: bool) -> String {
    format!("window.dispatchEvent(new CustomEvent('desk-drag', {{ detail: {{ over: {over} }} }}));")
}

/// `desk-drop` with the dropped files' paths; for a drag from a web page (no files), its
/// address (`url`) and markup (`html`, an image's <img src>), for the page to download.
fn drop_js(paths: &[PathBuf], web: Option<WebDrag>, images: Option<&DroppedImages>) -> String {
    let list: Vec<String> = paths.iter().map(|p| p.to_string_lossy().into_owned()).collect();
    let (url, html) = web.map(|w| (w.url, w.html)).unwrap_or_default();
    let detail = serde_json::json!({ "paths": list, "url": url, "html": html,
        "images": images.map(|images| images.register(paths)).unwrap_or_default() });
    format!("window.dispatchEvent(new CustomEvent('desk-drop', {{ detail: {detail} }}));")
}

#[derive(Default)]
struct WebDrag {
    url: Option<String>,
    html: Option<String>,
}

/// What a drag without files (an image or a link from a web page) carries. Tauri takes every
/// drag, so the page never sees these; read them from the drag pasteboard. An image with no
/// address (only its pixels) is saved under data/uploads and passed as a path.
#[cfg(target_os = "macos")]
fn web_drag() -> (Vec<PathBuf>, Option<WebDrag>) {
    use objc2_app_kit::{
        NSPasteboard, NSPasteboardNameDrag, NSPasteboardTypeHTML, NSPasteboardTypePNG, NSPasteboardTypeTIFF,
        NSPasteboardTypeURL,
    };
    unsafe {
        let pb = NSPasteboard::pasteboardWithName(NSPasteboardNameDrag);
        let text = |t| pb.stringForType(t).map(|s| s.to_string()).filter(|s| !s.is_empty());
        let web = WebDrag { url: text(NSPasteboardTypeURL), html: text(NSPasteboardTypeHTML) };
        if web.url.is_some() || web.html.is_some() {
            return (vec![], Some(web));
        }
        for (t, ext) in [(NSPasteboardTypePNG, "png"), (NSPasteboardTypeTIFF, "tiff")] {
            if let Some(data) = pb.dataForType(t) {
                return match save_image(&data.to_vec(), ext) {
                    Ok(p) => (vec![p], None),
                    Err(e) => {
                        eprintln!("[agent-desk] could not save dragged image: {e}");
                        (vec![], None)
                    }
                };
            }
        }
        (vec![], None)
    }
}

#[cfg(not(target_os = "macos"))]
fn web_drag() -> (Vec<PathBuf>, Option<WebDrag>) {
    (vec![], None)
}

/// Saves dragged image pixels as data/uploads/<today>/<random>-dragged.png (TIFF converted).
fn save_image(bytes: &[u8], ext: &str) -> Result<PathBuf, String> {
    let day = Command::new("/bin/date").arg("+%Y-%m-%d").output().map_err(|e| e.to_string())?;
    let dir = repo_dir().join("data/uploads").join(String::from_utf8_lossy(&day.stdout).trim());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stem = format!("{:08x}-dragged", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0));
    let raw = dir.join(format!("{stem}.{ext}"));
    std::fs::write(&raw, bytes).map_err(|e| e.to_string())?;
    if ext == "png" {
        return Ok(raw);
    }
    let png = dir.join(format!("{stem}.png"));
    let ok = Command::new("/usr/bin/sips").args(["-s", "format", "png"]).arg(&raw).arg("--out").arg(&png)
        .stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false);
    if ok {
        let _ = std::fs::remove_file(&raw);
        Ok(png)
    } else {
        Ok(raw)
    }
}

/// Only app entry paths get native capabilities; document preview URLs must never
/// inherit them just because they share the hub's origin. Query strings may vary.
fn notification_origin(hub: &Url) -> Option<String> {
    let host = match hub.host()? {
        url::Host::Domain(d) => d.to_string(),
        url::Host::Ipv4(ip) => ip.to_string(),
        url::Host::Ipv6(_) => return None,
    };
    // Do not interpret a configured page path as URLPattern wildcard syntax.
    if !hub.path().bytes().all(|b| b.is_ascii_alphanumeric() || b"/._-%".contains(&b)) {
        return None;
    }
    let port = hub.port().map(|p| format!(":{p}")).unwrap_or_default();
    // Fetch IPC checks the Origin (root); postMessage IPC checks the page URL.
    // Tauri expands a bare `/` to `*`, so keep both paths in an optional literal group.
    let page = hub.path().strip_prefix('/')?;
    let page = if page.is_empty() { "index.html" } else { page };
    Some(format!("{}://{host}{port}/{{{page}}}?", hub.scheme()))
}

#[cfg(test)]
mod preview_capability_tests {
    use super::*;
    use tauri::utils::acl::RemoteUrlPattern;

    #[test]
    fn image_drop_includes_a_read_ticket_without_embedding_bytes() {
        let path = std::env::temp_dir().join(format!("desk-image-drop-{}.png", std::process::id()));
        std::fs::write(&path, b"image bytes").unwrap();
        let images = DroppedImages::new(Url::parse("http://127.0.0.1:4317/").unwrap());
        let js = drop_js(&[path.clone()], None, Some(&images));
        std::fs::remove_file(path).unwrap();
        assert!(js.contains("\"images\":[{"), "native image drop must include image metadata: {js}");
        assert!(!js.contains("image bytes"));
    }

    #[test]
    fn unsupported_native_capability_keeps_dropped_image_paths() {
        let path = std::env::temp_dir().join(format!("desk-image-path-drop-{}.png", std::process::id()));
        std::fs::write(&path, b"image bytes").unwrap();
        for address in ["http://[::1]:4317/", "https://desk.example/app+entry"] {
            let hub = Url::parse(address).unwrap();
            let images = DroppedImages::new(hub.clone());
            assert!(images.permits(&hub));
            assert!(notification_origin(&hub).is_none());
            let js = drop_js(&[path.clone()], None, None);
            assert!(js.contains("\"images\":[]"), "unsupported IPC must not advertise image reads: {js}");
            assert!(js.contains(&serde_json::to_string(&vec![path.to_string_lossy()]).unwrap()));
            assert!(images.take("1").is_err(), "fallback must not reserve file handles");
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn native_capability_excludes_preview_and_api_paths() {
        let hub = Url::parse("http://127.0.0.1:4317/").unwrap();
        let pattern: RemoteUrlPattern = notification_origin(&hub).unwrap().parse().unwrap();
        for path in ["/", "/?openTask=t0", "/index.html"] {
            assert!(pattern.test(&hub.join(path).unwrap()), "app path {path}");
        }
        for path in ["/_preview/id/report.html", "/api/state", "/index.html/other"] {
            assert!(!pattern.test(&hub.join(path).unwrap()), "untrusted path {path}");
        }
        assert!(!pattern.test(&Url::parse("http://127.0.0.1:4318/").unwrap()));
        assert!(!pattern.test(&Url::parse("http://example.com:4317/").unwrap()));
    }

    #[test]
    fn nonroot_app_capability_accepts_fetch_ipc_origin_without_preview_access() {
        for path in ["/index.html", "/desk/", "/desk/index.html?openTask=t0"] {
            let hub = Url::parse(&format!("http://127.0.0.1:4317{path}")).unwrap();
            let pattern: RemoteUrlPattern = notification_origin(&hub).unwrap().parse().unwrap();
            assert!(pattern.test(&hub), "app URL {path}");
            let ipc_origin = Url::parse(&hub.origin().ascii_serialization()).unwrap();
            assert!(pattern.test(&ipc_origin), "fetch IPC Origin for {path}");
            for denied in ["/_preview/id/report.html", "/api/state", "/other.html", "/desk/other.html"] {
                assert!(!pattern.test(&hub.join(denied).unwrap()), "untrusted {denied} for {path}");
            }
            assert!(!pattern.test(&Url::parse("http://127.0.0.1:4318/").unwrap()));
            assert!(!pattern.test(&Url::parse("http://example.com:4317/").unwrap()));
        }
    }
}

#[cfg(target_os = "macos")]
fn startup_drag_capability() -> tauri::ipc::CapabilityBuilder {
    tauri::ipc::CapabilityBuilder::new("local-startup-drag")
        .local(true)
        .windows(["main"])
        .permission("core:window:allow-start-dragging")
        .permission("core:window:allow-internal-toggle-maximize")
}

fn desktop_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        // WebKit discarded this document. The bundled page can wait for the hub
        // even if the network has not returned yet after waking the Mac.
        let webview = webview.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(error) = webview.navigate(Url::parse("tauri://localhost/index.html").unwrap()) {
                eprintln!("[agent-desk] could not restore the connection page: {error}");
            }
        });
    });
    builder
        .plugin(tauri_plugin_opener::init())
        .manage(PendingMessage::default())
        .invoke_handler(tauri::generate_handler![desk_notify, desk_notify_permission, desk_message_take, desk_take_dropped_image, thread_windows::desk_window_action, hub_startup::desk_startup])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                notify::init(app.handle());
                navigation::init();
            }
            let menu = tauri::menu::Menu::default(app.handle())?;
            let reload = tauri::menu::MenuItem::with_id(app, "desk-reload", "새로 고침", true, Some("CmdOrCtrl+R"))?;
            let main_window = tauri::menu::MenuItem::with_id(app, "desk-main-window", "메인 창 열기", true, Some("CmdOrCtrl+Shift+M"))?;
            menu.append(&tauri::menu::Submenu::with_items(app, "보기", true, &[&reload, &main_window])?)?;
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| {
                if event.id().as_ref() == "desk-main-window" {
                    let _ = thread_windows::show_main(app);
                }
                if event.id().as_ref() == "desk-reload" {
                    if let Some(window) = app.webview_windows().into_values().find(|window| window.is_focused().unwrap_or(false)) {
                        if let Err(error) = window.reload() {
                            eprintln!("[agent-desk] reload failed: {error}");
                        }
                    }
                }
            });
            let startup = Arc::new(DesktopHub::new());
            let hub = startup.url.clone();
            app.manage(startup.clone());
            let mut native_capabilities = false;
            // App entry paths can show notifications or change this window's zoom.
            // The local connection page has separate permissions and cannot send notifications.
            // Tauri panics on a pattern it can't parse, and an IPv6 host ([::1]) is one: such a
            // hub gets no notifications rather than an app that won't start.
            if let Some(pattern) = notification_origin(&hub) {
                app.add_capability(
                    tauri::ipc::CapabilityBuilder::new("hub-notifications")
                        .remote(pattern)
                        .local(false)
                        .windows(["main", "thread-*"])
                        .permission("allow-desk-notify")
                        .permission("allow-desk-message-take")
                        .permission("allow-desk-take-dropped-image")
                        .permission("allow-desk-window-action")
                        .permission("allow-desk-notify-permission")
                        .permission("core:webview:allow-set-webview-zoom"),
                )?;
                native_capabilities = true;
            } else {
                eprintln!("[agent-desk] notifications off: hub address {hub} is not a plain host name or IPv4 address");
            }
            app.add_capability(
                tauri::ipc::CapabilityBuilder::new("local-window-zoom")
                    .local(true)
                    .windows(["main", "thread-*"])
                    .permission("allow-desk-startup")
                    .permission("core:webview:allow-set-webview-zoom"),
            )?;
            #[cfg(target_os = "macos")]
            app.add_capability(startup_drag_capability())?;
            app.manage(thread_windows::ThreadWindows::new(hub, native_capabilities));
            thread_windows::create_window(app.handle(), "main", true)?;
            startup.monitor();

            let _ = app.get_webview_window("main").map(|w| w.set_focus());
            Ok(())
        })
        .build(desktop_context())
        .expect("error while building Agent Desk")
        .run(|app, event| {
            thread_windows::handle_run_event(app, &event);
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<Arc<DesktopHub>>().close();
            }
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Reopen { .. }) {
                let _ = thread_windows::show_main(app);
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = event {
                for url in urls {
                    let href = if message_links::accepted_link(&url) {
                        url.to_string()
                    } else {
                        "agent-desk://invalid".to_string()
                    };
                    if let Ok(mut pending) = app.state::<PendingMessage>().0.lock() {
                        *pending = Some(href);
                    }
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                        let _ = window.eval("window.dispatchEvent(new Event('desk-message-pending'));");
                    }
                }
            }
        });
}
