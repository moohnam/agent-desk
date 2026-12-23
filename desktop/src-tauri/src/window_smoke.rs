//! Isolated real-WKWebView fixture; compiled only with native-window-tests.
use crate::thread_windows::{self, ThreadWindows};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Manager;

#[derive(Default)]
struct Probe {
    startup_checked: bool,
    child_ready: HashSet<String>,
    child_post: Option<u64>,
    child_events: usize,
    child_file: Option<String>,
    preview_denied: bool,
    failure: Option<String>,
    passed: bool,
    destroyed: HashSet<String>,
}

// Exercise the bundled connection page without starting a real hub.
#[tauri::command]
fn desk_startup(
    retry: bool,
    window: tauri::WebviewWindow,
    probe: tauri::State<'_, Arc<Mutex<Probe>>>,
) -> Result<Value, String> {
    if probe.lock().unwrap().startup_checked {
        return Ok(json!({"ready": retry}));
    }
    window.eval(r#"
      const draggable = () => document.elementFromPoint(160,22)?.getAttribute('data-tauri-drag-region') === '';
      const initial = draggable();
      const verify = async () => {
        if (document.querySelector('#status').textContent !== 'fixture error') return;
        observer.disconnect();
        const retry = document.querySelector('#retry');
        const ok = initial && draggable() && !retry.hasAttribute('data-tauri-drag-region');
        await window.__TAURI__.core.invoke('desk_window_probe', {action:ok?'startup':'failed',value:'startup and error drag region'});
        if (ok) retry.click();
      };
      const observer = new MutationObserver(verify);
      observer.observe(document.querySelector('#status'),{childList:true});
      void verify();
    "#).map_err(|e| e.to_string())?;
    Ok(json!({"error":"fixture error"}))
}

#[tauri::command]
fn desk_window_probe(
    action: String,
    value: Value,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    probe: tauri::State<'_, Arc<Mutex<Probe>>>,
) -> Result<Value, String> {
    match action.as_str() {
        "startup" => {
            probe.lock().unwrap().startup_checked = true;
            Ok(Value::Null)
        }
        "zoom" => {
            window
                .set_zoom(value.as_f64().ok_or("zoom")?)
                .map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "buttonCenters" => {
            use objc2_app_kit::{NSWindow, NSWindowButton};
            let _main = objc2::MainThreadMarker::new().ok_or("AppKit requires the main thread")?;
            // The command runs synchronously on the main thread while its window is alive.
            let native = unsafe {
                &*window
                    .ns_window()
                    .map_err(|e| e.to_string())?
                    .cast::<NSWindow>()
            };
            let mut centers = Vec::new();
            for kind in [
                NSWindowButton::CloseButton,
                NSWindowButton::MiniaturizeButton,
                NSWindowButton::ZoomButton,
            ] {
                let button = native
                    .standardWindowButton(kind)
                    .ok_or("missing window button")?;
                let rect = button.convertRect_toView(button.bounds(), None);
                centers.push(native.frame().size.height - rect.origin.y - rect.size.height / 2.0);
            }
            println!("Native window button centers: {centers:?}");
            Ok(json!(centers))
        }
        "inspect" => {
            let p = probe.lock().unwrap();
            let windows: Vec<_> = app
                .webview_windows()
                .into_values()
                .map(|w| json!({"label":w.label(),"visible":w.is_visible().unwrap_or(false)}))
                .collect();
            Ok(
                json!({"windows":windows,"ready":p.child_ready,"post":p.child_post,"file":p.child_file,"events":p.child_events,"previewDenied":p.preview_denied,"failure":p.failure}),
            )
        }
        "childReady" => {
            probe
                .lock()
                .unwrap()
                .child_ready
                .insert(window.label().into());
            Ok(Value::Null)
        }
        "childEvent" => {
            let mut p = probe.lock().unwrap();
            p.child_events += 1;
            p.child_post = value["postId"].as_u64();
            p.child_file = value["fileHref"].as_str().map(str::to_owned);
            Ok(Value::Null)
        }
        "closeMain" => {
            app.get_webview_window("main")
                .unwrap()
                .close()
                .map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "childQueue" | "childTask" | "childFile" | "childClose" | "childPreview" => {
            let child = app
                .webview_windows()
                .into_values()
                .find(|w| w.label().starts_with("thread-"))
                .ok_or("missing child")?;
            if action == "childPreview" {
                let url = child
                    .url()
                    .map_err(|e| e.to_string())?
                    .join("/_preview/probe.html")
                    .unwrap();
                child.navigate(url).map_err(|e| e.to_string())?;
            } else {
                let operation = match action.as_str() {
                    "childFile" => "openMain({taskId:'main-task',fileHref:'./other.ts:12'})",
                    "childQueue" => "openMain({queue:true})",
                    "childTask" => "openMain({taskId:'main-task',postId:12})",
                    _ => "close()",
                };
                child
                    .eval(format!("window.__AGENT_DESK_WINDOWS__.{operation}"))
                    .map_err(|e| e.to_string())?;
            }
            Ok(Value::Null)
        }
        "previewDenied" => {
            probe.lock().unwrap().preview_denied = true;
            Ok(Value::Null)
        }
        "passed" => {
            probe.lock().unwrap().passed = true;
            app.exit(0);
            Ok(Value::Null)
        }
        "failed" => {
            eprintln!("probe failure: {value}");
            probe.lock().unwrap().failure = Some(value.to_string());
            app.exit(1);
            Ok(Value::Null)
        }
        _ => Err("unknown probe".into()),
    }
}

const PAGE: &str = r#"<!doctype html><meta charset="utf-8"><title>Isolated native window fixture</title><p>Native window lifecycle fixture</p><script>
const probe = (action,value=null) => window.__TAURI__.core.invoke('desk_window_probe',{action,value});
const assert = (ok,message) => { if (!ok) throw Error(message); };
const wait = async (predicate,label) => { for(let i=0;i<200;i++){const state=await probe('inspect');if(predicate(state))return state;await new Promise(r=>setTimeout(r,25));}throw Error('timeout: '+label); };
(async()=>{
  if(location.pathname.startsWith('/_preview/')) {
    assert(!window.__AGENT_DESK_WINDOWS__,'preview must not expose native window bridge');
    let denied=false;try{await window.__TAURI__.core.invoke('desk_window_action',{action:'detach',input:{taskId:'forged'}});}catch{denied=true;}
    assert(denied,'preview IPC must reject native actions'); await probe('previewDenied');return;
  }
  const bridge=window.__AGENT_DESK_WINDOWS__;
  assert(!!bridge,'trusted app entry must expose bridge');
  if(window.__AGENT_DESK_THREAD_WINDOW__) {
    const target=window.__AGENT_DESK_THREAD_WINDOW__;
    assert(target.taskId==='w:source:task','scoped task inherited');
    assert(target.postId===42&&target.codeVisible===true&&target.referencesVisible===true,'post and pinned panels inherited');
    window.addEventListener('desk-thread-open',event=>void probe('childEvent',event.detail));
    await bridge.sync();await probe('childReady');return;
  }
  await wait(()=>document.querySelector('html.mac-toolbar'),'toolbar');
  const centers=await probe('buttonCenters');
  assert(centers.every(y=>Math.abs(y-22)<=1),'native toolbar alignment '+centers);
  const bar=document.createElement('div');
  bar.className='topbar';
  document.body.append(bar);
  const initialWidth=innerWidth;
  for (const zoom of [0.8,0.6,1]) {
    await probe('zoom',zoom);
    await wait(()=>Math.abs(innerWidth*zoom-initialWidth)<1 &&
      Math.abs(parseFloat(getComputedStyle(bar).paddingLeft)*zoom-88)<1 &&
      Math.abs(parseFloat(getComputedStyle(bar).minHeight)*zoom-44)<1,'toolbar zoom '+zoom);
  }
  bar.remove();
  const opened=[];
  window.addEventListener('desk-main-open',event=>opened.push(event.detail));
  await bridge.sync();
  let denied=false;try{await bridge.close();}catch{denied=true;}assert(denied,'main cannot be closed through detached-window command');
  denied=false;try{await bridge.detach({taskId:'task',url:'https://evil.example/'});}catch{denied=true;}assert(denied,'page cannot supply a native destination URL');
  await bridge.detach({taskId:'w:source:task',postId:42,codeVisible:true,referencesVisible:true});
  let state=await wait(s=>s.ready.length===1,'first detached window ready');
  assert(state.windows.length===2,'main and one detached window');
  assert(window.__AGENT_DESK_DETACHED_TASKS__.join()==='w:source:task','native detached list delivered');
  await bridge.detach({taskId:'w:source:task'});
  state=await probe('inspect');assert(state.windows.length===2&&state.events===0,'plain focus reuses window without resetting message');
  await bridge.detach({taskId:'w:source:task',postId:99});
  state=await wait(s=>s.post===99,'existing window deep link');assert(state.events===1,'one explicit deep-link event');
  await bridge.detach({taskId:'w:source:task',fileHref:'./source.ts#L9'});
  state=await wait(s=>s.file==='./source.ts#L9','detached window receives task file');
  assert(state.events===2,'one explicit file event');
  await probe('closeMain');
  state=await wait(s=>s.windows.find(w=>w.label==='main')?.visible===false,'main hidden');
  assert(state.windows.length===2&&state.windows.find(w=>w.label.startsWith('thread-')).visible,'closing main keeps detached window');
  await probe('childQueue');
  await wait(s=>s.windows.find(w=>w.label==='main')?.visible===true&&opened.some(x=>x.queue),'queue restores main');
  await probe('childTask');await wait(()=>opened.some(x=>x.taskId==='main-task'&&x.postId===12),'main receives scoped message target');
  await probe('childFile');
  await wait(()=>opened.some(x=>x.taskId==='main-task'&&x.fileHref==='./other.ts:12'),'main receives search result file');
  await probe('childClose');state=await wait(s=>s.windows.length===1,'detached close destroys only detached window');
  assert(state.events===2,'main-window actions must not replay an old detached message');
  await wait(()=>window.__AGENT_DESK_DETACHED_TASKS__.length===0,'detached list cleared');
  await bridge.detach({taskId:'w:source:task',postId:42,codeVisible:true,referencesVisible:true});
  await wait(s=>s.ready.length===2,'recreated detached window ready');
  await probe('childPreview');await wait(s=>s.previewDenied,'untrusted preview denied');
  const restoredCenters=await probe('buttonCenters');
  assert(restoredCenters.every(y=>Math.abs(y-22)<=1),'restored toolbar alignment '+restoredCenters);
  await probe('passed');
})().catch(error=>void probe('failed',String(error)+' '+error.stack));
</script>"#;

pub fn run() {
    let server = TcpListener::bind("127.0.0.1:0").expect("isolated HTTP fixture");
    let hub = url::Url::parse(&format!("http://{}/", server.local_addr().unwrap())).unwrap();
    std::thread::spawn(move || {
        for socket in server.incoming() {
            let Ok(mut socket) = socket else {
                return;
            };
            // An idle WebKit connection must not block a subsequent preview request.
            std::thread::spawn(move || {
                let mut buffer = [0; 8192];
                if !matches!(socket.read(&mut buffer), Ok(n) if n > 0) {
                    return;
                }
                let _ = write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    PAGE.len(), PAGE
                );
            });
        }
    });
    let probe = Arc::new(Mutex::new(Probe::default()));
    let kept = probe.clone();
    let test_hub = hub.clone();
    let app = tauri::Builder::default()
        .manage(probe)
        .invoke_handler(tauri::generate_handler![
            desk_startup,
            thread_windows::desk_window_action,
            desk_window_probe
        ])
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window
                    .app_handle()
                    .state::<Arc<Mutex<Probe>>>()
                    .lock()
                    .unwrap()
                    .destroyed
                    .insert(window.label().into());
            }
        })
        .setup(move |app| {
            app.manage(ThreadWindows::new(test_hub.clone(), true));
            // Startup is mocked. No notifications, opener or hub processes are registered.
            // Window actions use precisely the production capability and runtime URL checks.
            let pattern = crate::notification_origin(&test_hub).unwrap();
            app.add_capability(
                tauri::ipc::CapabilityBuilder::new("fixture-window-actions")
                    .remote(pattern)
                    .local(false)
                    .windows(["main", "thread-*"])
                    .permission("allow-desk-window-action"),
            )?;
            app.add_capability(
                tauri::ipc::CapabilityBuilder::new("fixture-probe")
                    .remote(format!("{}*", test_hub))
                    .local(false)
                    .windows(["main", "thread-*"])
                    .permission("allow-desk-window-probe"),
            )?;
            app.add_capability(crate::startup_drag_capability())?;
            app.add_capability(
                tauri::ipc::CapabilityBuilder::new("fixture-startup")
                    .local(true)
                    .windows(["main"])
                    .permission("allow-desk-startup")
                    .permission("allow-desk-window-probe"),
            )?;
            thread_windows::create_window(app.handle(), "main", true)?;
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(30));
                if !handle.state::<Arc<Mutex<Probe>>>().lock().unwrap().passed {
                    handle.exit(2);
                }
            });
            Ok(())
        })
        .build(crate::desktop_context())
        .expect("isolated native fixture app");
    let handle = app.handle().clone();
    let exit_code = app.run_return(|app, event| thread_windows::handle_run_event(app, &event));
    assert_eq!(exit_code, 0, "native window fixture exit status");
    let result = kept.lock().unwrap();
    assert!(
        result.passed,
        "native window fixture failed: {:?}",
        result.failure
    );
    assert!(
        handle.webview_windows().is_empty(),
        "app exit must destroy all native windows"
    );
    println!("native WKWebView: scoped task/post/panels, unique window/focus, deep-link, main hide/restore, detached close, preview IPC denial and full app exit passed");
}
