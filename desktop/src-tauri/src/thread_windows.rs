//! Native windows share the same trusted app entry and keep one window per scoped task.
use crate::dropped_images::DroppedImages;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;
use tauri::{
    AppHandle, DragDropEvent, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use url::Url;

#[derive(Default)]
struct Registry {
    next: u64,
    threads: BTreeMap<String, (String, Value)>,
    images: HashMap<String, DroppedImages>,
    ready: HashSet<String>,
    main_open: Option<Value>,
    quit_code: Option<i32>,
}

pub(super) struct ThreadWindows {
    hub: Url,
    registry: Mutex<Registry>,
    native_capabilities: bool,
}

pub(super) fn trusted_page(hub: &Url, url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.origin() == hub.origin()
        && (url.path() == hub.path() || hub.path() == "/" && url.path() == "/index.html")
        && url.username().is_empty()
        && url.password().is_none()
}

fn identifier(value: &Value) -> bool {
    value.as_str().is_some_and(|id| {
        !id.is_empty()
            && id.len() <= 512
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-:".contains(&b))
    })
}

/// A file reference is passed to the task preview UI and never used as a window URL.
fn validate_target(input: &Value, detached: bool) -> Result<(), String> {
    let object = input
        .as_object()
        .ok_or("창 열기 대상이 올바르지 않습니다")?;
    let allowed = if detached {
        &[
            "taskId",
            "postId",
            "referencesVisible",
            "codeVisible",
            "subagentsVisible",
            "fileHref",
        ][..]
    } else {
        &["taskId", "postId", "queue", "fileHref"][..]
    };
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("지원하지 않는 창 열기 옵션입니다".into());
    }
    if detached && !object.contains_key("taskId")
        || object.get("taskId").is_some_and(|id| !identifier(id))
    {
        return Err("작업 식별자가 올바르지 않습니다".into());
    }
    if let Some(href) = object.get("fileHref") {
        let valid = href.as_str().is_some_and(|href| {
            !href.is_empty()
                && href.len() <= 16384
                && !href.chars().any(char::is_control)
                && Url::parse(href).map_or(true, |url| {
                    url.scheme() == "file" && url.host_str().is_none_or(|host| host == "localhost")
                })
        });
        if !valid || !object.contains_key("taskId") {
            return Err("파일 참조가 올바르지 않습니다".into());
        }
    }
    if let Some(post) = object.get("postId") {
        if !object.contains_key("taskId")
            || !post
                .as_u64()
                .is_some_and(|id| id > 0 && id <= 9_007_199_254_740_991)
        {
            return Err("글 식별자가 올바르지 않습니다".into());
        }
    }
    for key in [
        "referencesVisible",
        "codeVisible",
        "subagentsVisible",
        "queue",
    ] {
        if object.get(key).is_some_and(|value| !value.is_boolean()) {
            return Err("창 표시 옵션이 올바르지 않습니다".into());
        }
    }
    if object.get("queue") == Some(&Value::Bool(true)) && object.contains_key("taskId") {
        return Err("작업과 대기열은 한 번에 열 수 없습니다".into());
    }
    Ok(())
}

impl ThreadWindows {
    pub(super) fn new(hub: Url, native_capabilities: bool) -> Self {
        Self {
            hub,
            native_capabilities,
            registry: Mutex::new(Registry::default()),
        }
    }

    fn known(registry: &Registry, label: &str) -> bool {
        label == "main"
            || registry
                .threads
                .values()
                .any(|(registered, _)| registered == label)
    }

    fn authorize(&self, label: &str, url: &Url) -> Result<(), String> {
        if !trusted_page(&self.hub, url)
            || !Self::known(
                &*self
                    .registry
                    .lock()
                    .map_err(|_| "창 상태를 확인하지 못했습니다")?,
                label,
            )
        {
            return Err("신뢰된 앱 창에서만 창을 관리할 수 있습니다".into());
        }
        Ok(())
    }

    pub(super) fn images(&self, window: &WebviewWindow) -> Result<DroppedImages, String> {
        self.authorize(
            window.label(),
            &window.url().map_err(|_| "창 주소를 확인하지 못했습니다")?,
        )?;
        self.registry
            .lock()
            .map_err(|_| "창 상태를 확인하지 못했습니다")?
            .images
            .get(window.label())
            .cloned()
            .ok_or_else(|| "이 창에서 드롭한 이미지를 찾을 수 없습니다".into())
    }

    fn snapshot(&self, label: &str, take_main: bool) -> Value {
        let Ok(mut registry) = self.registry.lock() else {
            return json!({"tasks":[]});
        };
        let tasks: Vec<_> = registry.threads.keys().collect();
        let thread = registry
            .threads
            .values()
            .find(|(registered, _)| registered == label)
            .map(|(_, target)| target.clone());
        let tasks = json!(tasks);
        let main_open = if label == "main" && take_main {
            registry.main_open.take()
        } else {
            None
        };
        json!({"tasks":tasks,"thread":thread,"mainOpen":main_open})
    }

    fn script(&self, label: &str) -> String {
        let snapshot = self.snapshot(label, false);
        if !self.native_capabilities {
            return String::new();
        }
        include_str!("thread_windows.js").replace(
            "__DESK_CONFIGURATION__",
            &json!({
                "compactTitle":cfg!(target_os = "macos") && label == "main",
                "hub":self.hub.as_str(),"tasks":snapshot["tasks"],"thread":snapshot["thread"]
            })
            .to_string(),
        )
    }

    fn broadcast_tasks(&self, app: &AppHandle) {
        let tasks = self.snapshot("main", false)["tasks"].clone();
        let script = format!("window.__AGENT_DESK_DETACHED_TASKS__={tasks};window.dispatchEvent(new CustomEvent('desk-detached-tasks',{{detail:{tasks}}}));");
        for window in app.webview_windows().into_values() {
            if window
                .url()
                .is_ok_and(|url| self.authorize(window.label(), &url).is_ok())
            {
                let _ = window.eval(&script);
            }
        }
    }

    fn forget(&self, app: &AppHandle, label: &str) {
        if let Ok(mut registry) = self.registry.lock() {
            registry
                .threads
                .retain(|_, (registered, _)| registered != label);
            if let Some(images) = registry.images.remove(label) {
                images.clear();
            }
            registry.ready.remove(label);
        }
        self.broadcast_tasks(app);
    }
}

/// Close every native window before completing an application quit. Main-window close
/// remains a hide operation; app quit bypasses that handler with `destroy`.
pub(super) fn handle_run_event(app: &AppHandle, event: &tauri::RunEvent) {
    let windows = app.state::<ThreadWindows>();
    match event {
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            let native = app.webview_windows();
            let requested = {
                let Ok(mut registry) = windows.registry.lock() else {
                    return;
                };
                *registry.quit_code.get_or_insert(code.unwrap_or(0))
            };
            if native.is_empty() && *code == Some(requested) {
                return;
            }
            api.prevent_exit();
            if native.is_empty() {
                app.exit(requested);
            } else {
                for window in native.into_values() {
                    if let Err(error) = window.destroy() {
                        eprintln!("[agent-desk] could not close window on quit: {error}");
                    }
                }
            }
        }
        tauri::RunEvent::WindowEvent {
            event: WindowEvent::Destroyed,
            ..
        } => {
            let requested = windows
                .registry
                .lock()
                .ok()
                .and_then(|registry| registry.quit_code);
            if let Some(code) = requested {
                if app.webview_windows().is_empty() {
                    app.exit(code);
                }
            }
        }
        _ => {}
    }
}

fn show(window: &WebviewWindow) -> Result<(), String> {
    window
        .unminimize()
        .and_then(|_| window.show())
        .and_then(|_| window.set_focus())
        .map_err(|error| error.to_string())
}

pub(super) fn show_main(app: &AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or("메인 창을 찾을 수 없습니다")?;
    let windows = app.state::<ThreadWindows>();
    if window.url().is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https") && !trusted_page(&windows.hub, &url)
    }) {
        window
            .navigate(windows.hub.clone())
            .map_err(|error| error.to_string())?;
    }
    show(&window)
}

fn emit(window: &WebviewWindow, name: &str, target: &Value) -> Result<(), String> {
    window
        .eval(format!(
            "window.dispatchEvent(new CustomEvent({},{{detail:{target}}}));",
            json!(name)
        ))
        .map_err(|error| error.to_string())
}

fn detach(app: &AppHandle, windows: &ThreadWindows, target: Value) -> Result<(), String> {
    validate_target(&target, true)?;
    let task = target["taskId"].as_str().unwrap().to_string();
    let (label, existing, ready) = {
        let mut registry = windows
            .registry
            .lock()
            .map_err(|_| "창 상태를 확인하지 못했습니다")?;
        if let Some((label, saved)) = registry.threads.get_mut(&task) {
            // An existing window keeps its panels unless an explicit new view flag was supplied.
            let saved = saved.as_object_mut().unwrap();
            if target.get("postId").is_some() && target.get("fileHref").is_none() {
                saved.remove("fileHref");
            }
            for (key, value) in target.as_object().unwrap() {
                saved.insert(key.clone(), value.clone());
            }
            let label = label.clone();
            let ready = registry.ready.contains(&label);
            (label, true, ready)
        } else {
            registry.next += 1;
            let label = format!("thread-{}", registry.next);
            registry
                .threads
                .insert(task, (label.clone(), target.clone()));
            (label, false, false)
        }
    };
    if existing {
        let window = app
            .get_webview_window(&label)
            .ok_or("분리 창을 여는 중입니다. 잠시 뒤 다시 눌러 주세요")?;
        show(&window)?;
        if window
            .url()
            .is_ok_and(|url| trusted_page(&windows.hub, &url))
        {
            if ready && (target.get("postId").is_some() || target.get("fileHref").is_some()) {
                // Deep links update the message, while omitted panel flags leave the current view alone.
                emit(&window, "desk-thread-open", &target)?;
            }
        } else {
            window
                .navigate(windows.hub.clone())
                .map_err(|error| error.to_string())?;
        }
    } else if let Err(error) = create_window(app, &label, false) {
        windows.forget(app, &label);
        return Err(error);
    }
    windows.broadcast_tasks(app);
    Ok(())
}

#[tauri::command]
pub(super) async fn desk_window_action(
    action: String,
    input: Value,
    window: WebviewWindow,
    app: AppHandle,
    windows: tauri::State<'_, ThreadWindows>,
) -> Result<Value, String> {
    windows.authorize(
        window.label(),
        &window.url().map_err(|_| "창 주소를 확인하지 못했습니다")?,
    )?;
    match action.as_str() {
        #[cfg(target_os = "macos")]
        "toolbarWidth" if window.label() == "main" => {
            let size = window.inner_size().map_err(|e| e.to_string())?;
            let scale = window.scale_factor().map_err(|e| e.to_string())?;
            return Ok(json!(size.width as f64 / scale));
        }
        #[cfg(target_os = "macos")]
        "dragToolbar" if window.label() == "main" => {
            window.start_dragging().map_err(|error| error.to_string())?;
            return Ok(Value::Null);
        }
        "detach" => detach(&app, &windows, input)?,
        "openMain" => {
            validate_target(&input, false)?;
            show_main(&app)?;
            let main = app
                .get_webview_window("main")
                .ok_or("메인 창을 찾을 수 없습니다")?;
            let ready = {
                let mut registry = windows
                    .registry
                    .lock()
                    .map_err(|_| "창 상태를 확인하지 못했습니다")?;
                registry.main_open = Some(input.clone());
                registry.ready.contains("main")
            };
            if ready && main.url().is_ok_and(|url| trusted_page(&windows.hub, &url)) {
                emit(&main, "desk-main-open", &input)?;
                windows
                    .registry
                    .lock()
                    .map_err(|_| "창 상태를 확인하지 못했습니다")?
                    .main_open = None;
            }
        }
        "close" => {
            if window.label() == "main" {
                return Err("분리된 스레드 창만 닫을 수 있습니다".into());
            }
            window.close().map_err(|error| error.to_string())?;
        }
        "sync" => {
            windows
                .registry
                .lock()
                .map_err(|_| "창 상태를 확인하지 못했습니다")?
                .ready
                .insert(window.label().into());
        }
        _ => return Err("지원하지 않는 창 명령입니다".into()),
    }
    Ok(windows.snapshot(window.label(), action == "sync"))
}

/// Shared shell construction keeps navigation, drops and zoom identical in every app window.
pub(super) fn create_window(
    app: &AppHandle,
    label: &str,
    main: bool,
) -> Result<WebviewWindow, String> {
    let windows = app.state::<ThreadWindows>();
    let hub = windows.hub.clone();
    let dropped = DroppedImages::new(hub.clone());
    windows
        .registry
        .lock()
        .map_err(|_| "창 상태를 확인하지 못했습니다")?
        .images
        .insert(label.into(), dropped.clone());
    let nav_hub = hub.clone();
    let nav_dropped = dropped.clone();
    let nav_handle = app.clone();
    let nav_label = label.to_string();
    let popup_handle = app.clone();
    let url = if main {
        WebviewUrl::App("index.html".into())
    } else {
        WebviewUrl::External(hub.clone())
    };
    let script = format!("{}\n{}", crate::init_script(&hub), windows.script(label));
    let builder = WebviewWindowBuilder::new(app, label, url);
    #[cfg(target_os = "macos")]
    let builder = if main && windows.native_capabilities {
        builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            // Wry adds this inset to the button height, not the button origin.
            // The native smoke test checks the center against the 44pt web toolbar.
            .traffic_light_position(tauri::LogicalPosition::new(14.0, 24.0))
    } else {
        builder
    };
    let window = builder
        .title(if main {
            "Agent Desk"
        } else {
            "Agent Desk · 스레드"
        })
        .inner_size(if main { 1500.0 } else { 980.0 }, 950.0)
        .min_inner_size(if main { 800.0 } else { 600.0 }, 500.0)
        .zoom_hotkeys_enabled(true)
        .initialization_script(script)
        .on_navigation(move |url| {
            let accepted = match url.scheme() {
                "http" | "https" => {
                    if crate::same_origin(url, &nav_hub) {
                        true
                    } else {
                        let _ = nav_handle.opener().open_url(url.as_str(), None::<&str>);
                        false
                    }
                }
                _ => true,
            };
            // A link sent to the browser leaves this document and its listeners alive.
            if accepted {
                nav_dropped.clear();
                if let Ok(mut registry) = nav_handle.state::<ThreadWindows>().registry.lock() {
                    registry.ready.remove(&nav_label);
                }
            }
            accepted
        })
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                let _ = popup_handle.opener().open_url(url.as_str(), None::<&str>);
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build()
        .map_err(|error| error.to_string())?;
    let target = window.clone();
    let event_handle = app.clone();
    let event_label = label.to_string();
    let image_reader = windows.native_capabilities;
    window.on_window_event(move |event| {
        if main {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = target.hide();
            }
        }
        if matches!(event, WindowEvent::Destroyed) {
            dropped.clear();
            event_handle
                .state::<ThreadWindows>()
                .forget(&event_handle, &event_label);
        }
        if let WindowEvent::DragDrop(dd) = event {
            if !target.url().is_ok_and(|url| dropped.permits(&url)) {
                return;
            }
            let js = match dd {
                DragDropEvent::Enter { .. } => crate::drag_js(true),
                DragDropEvent::Over { .. } => return,
                DragDropEvent::Leave => crate::drag_js(false),
                DragDropEvent::Drop { paths, .. } => {
                    let reader = if image_reader { Some(&dropped) } else { None };
                    let js = if paths.is_empty() {
                        let (saved, web) = crate::web_drag();
                        crate::drop_js(&saved, web, reader)
                    } else {
                        crate::drop_js(paths, None, reader)
                    };
                    format!("{js}\n{}", crate::drag_js(false))
                }
                _ => return,
            };
            if let Err(error) = target.eval(&js) {
                eprintln!("[agent-desk] eval failed: {error}");
            }
        }
    });
    Ok(window)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trusted_entry_excludes_previews_other_origins_and_unknown_windows() {
        for entry in ["/", "/desk/", "/index.html"] {
            let hub = Url::parse(&format!("http://127.0.0.1:4317{entry}")).unwrap();
            let windows = ThreadWindows::new(hub.clone(), true);
            for path in [entry.to_string(), format!("{entry}?openTask=w:source:task")] {
                assert!(windows.authorize("main", &hub.join(&path).unwrap()).is_ok());
            }
            for denied in ["/_preview/id/report.html", "/api/state", "/other"] {
                assert!(windows
                    .authorize("main", &hub.join(denied).unwrap())
                    .is_err());
            }
            assert!(windows
                .authorize("main", &Url::parse("http://127.0.0.1:4318/").unwrap())
                .is_err());
            assert!(windows
                .authorize("main", &Url::parse("https://example.com/").unwrap())
                .is_err());
            assert!(windows.authorize("thread-forged", &hub).is_err());
            windows
                .registry
                .lock()
                .unwrap()
                .threads
                .insert("task".into(), ("thread-1".into(), json!({"taskId":"task"})));
            assert!(windows.authorize("thread-1", &hub).is_ok());
        }
    }
    #[test]
    fn targets_accept_scoped_messages_and_panels_but_no_routes_or_script() {
        assert!(validate_target(&json!({"taskId":"w:source-1:task_2","postId":9_000_000_000_001_u64,"codeVisible":true}), true).is_ok());
        assert!(
            validate_target(&json!({"taskId":"task","fileHref":"./src/lib.rs#L2"}), true).is_ok()
        );
        for input in [
            json!({}),
            json!({"taskId":"","fileHref":"note.md"}),
            json!({"taskId":"task","fileHref":"https://elsewhere.test/note.md"}),
            json!({"taskId":"task","fileHref":"file://elsewhere.test/note.md"}),
            json!({"taskId":"task","fileHref":0}),
            json!({"taskId":""}),
            json!({"taskId":"../task"}),
            json!({"taskId":"task","url":"https://evil"}),
            json!({"taskId":"task","postId":0}),
            json!({"taskId":"task","postId":1.5}),
            json!({"taskId":"task","postId":9_007_199_254_740_992_u64}),
            json!({"taskId":"task","codeVisible":"true"}),
            json!({"taskId":"task","queue":true}),
        ] {
            assert!(validate_target(&input, true).is_err(), "{input}");
        }
        for input in [
            json!({}),
            json!({"queue":true}),
            json!({"taskId":"task","postId":42}),
        ] {
            assert!(validate_target(&input, false).is_ok());
        }
        for input in [
            json!({"postId":42}),
            json!({"fileHref":"note.md"}),
            json!({"taskId":"task","queue":true}),
            json!({"queue":"true"}),
        ] {
            assert!(validate_target(&input, false).is_err());
        }
    }
    #[test]
    fn unsupported_capabilities_never_advertise_the_window_bridge() {
        for url in ["http://[::1]:4317/", "https://desk.example/app+entry"] {
            let hub = Url::parse(url).unwrap();
            assert!(crate::notification_origin(&hub).is_none());
            let windows = ThreadWindows::new(hub, false);
            assert!(windows.script("main").is_empty());
        }
    }
    #[test]
    fn snapshots_preserve_scoped_tasks_and_take_main_requests_only_in_main_sync() {
        let windows = ThreadWindows::new(Url::parse("http://127.0.0.1:4317/").unwrap(), true);
        {
            let mut registry = windows.registry.lock().unwrap();
            registry.threads.insert(
                "w:source:task".into(),
                (
                    "thread-1".into(),
                    json!({"taskId":"w:source:task","postId":42,"referencesVisible":true}),
                ),
            );
            registry.main_open = Some(json!({"queue":true}));
        }
        assert_eq!(
            windows.snapshot("main", false)["tasks"],
            json!(["w:source:task"])
        );
        assert_eq!(windows.snapshot("thread-1", true)["thread"]["postId"], 42);
        assert!(windows.snapshot("thread-1", true)["mainOpen"].is_null());
        assert_eq!(
            windows.snapshot("main", true)["mainOpen"],
            json!({"queue":true})
        );
        assert!(windows.snapshot("main", true)["mainOpen"].is_null());
    }
}
