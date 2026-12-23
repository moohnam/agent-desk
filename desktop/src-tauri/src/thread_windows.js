// Native values are substituted as JSON by Rust, never read from page-controlled globals.
(() => {
  const config = __DESK_CONFIGURATION__;
  const hub = new URL(config.hub);
  const here = new URL(location.href);
  if (here.origin !== hub.origin || !['http:', 'https:'].includes(here.protocol) ||
      (here.pathname !== hub.pathname && !(hub.pathname === '/' && here.pathname === '/index.html')) ||
      here.username || here.password) return;
  if (config.compactTitle) {
    const setup = () => {
      document.documentElement.classList.add('mac-toolbar');
      // Reserve space for native window controls even with an older hub frontend.
      const style = document.createElement('style');
      style.textContent = 'html.mac-toolbar .topbar { padding-left: 88px; }';
      document.head.append(style);
      // WKWebView reports outerWidth as zero. Compare CSS pixels with native points.
      let revision = 0;
      const fit = async () => {
        const current = ++revision;
        const width = await window.__TAURI__.core.invoke('desk_window_action', { action:'toolbarWidth', input:{} });
        if (current !== revision || !(width > 0)) return;
        const ratio = Math.max(1, window.innerWidth / width);
        style.textContent = `html.mac-toolbar .topbar { padding-left: ${88 * ratio}px; min-height: ${44 * ratio}px; }`;
      };
      window.addEventListener('resize', fit);
      void fit();
    };
    if (document.head) setup();
    else document.addEventListener('DOMContentLoaded', setup, { once: true });
    document.addEventListener('mousedown', event => {
      if (!event.isTrusted || event.button !== 0 || event.ctrlKey ||
          !event.target.matches('.topbar, .topbar > .attn, .topbar > .top-actions')) return;
      event.preventDefault();
      void window.__TAURI__.core.invoke('desk_window_action', { action:'dragToolbar', input:{} });
    });
  }
  window.__AGENT_DESK_DETACHED_TASKS__ = config.tasks;
  const initialThread = config.thread;
  if (initialThread) window.__AGENT_DESK_THREAD_WINDOW__ = initialThread;
  const fingerprint = target => JSON.stringify(target, Object.keys(target || {}).sort());
  let currentThread = fingerprint(initialThread);
  // Native deep links and command replies share one view snapshot, so opening the main
  // window later does not replay an already handled message in this detached window.
  window.addEventListener('desk-thread-open', event => {
    window.__AGENT_DESK_THREAD_WINDOW__ = { ...window.__AGENT_DESK_THREAD_WINDOW__, ...event.detail };
    if (event.detail.postId != null && !event.detail.fileHref) delete window.__AGENT_DESK_THREAD_WINDOW__.fileHref;
    currentThread = fingerprint(window.__AGENT_DESK_THREAD_WINDOW__);
  });
  const apply = snapshot => {
    window.__AGENT_DESK_DETACHED_TASKS__ = snapshot.tasks;
    window.dispatchEvent(new CustomEvent('desk-detached-tasks', { detail: snapshot.tasks }));
    if (snapshot.thread) {
      window.__AGENT_DESK_THREAD_WINDOW__ = snapshot.thread;
      const next = fingerprint(snapshot.thread);
      if (next !== currentThread) {
        currentThread = next;
        window.dispatchEvent(new CustomEvent('desk-thread-open', { detail: snapshot.thread }));
      }
    }
    if (snapshot.mainOpen) window.dispatchEvent(new CustomEvent('desk-main-open', { detail: snapshot.mainOpen }));
  };
  const invoke = (action, input = {}) => window.__TAURI__.core.invoke('desk_window_action', { action, input }).then(apply);
  window.__AGENT_DESK_WINDOWS__ = Object.freeze({
    detach: target => invoke('detach', target),
    openMain: target => invoke('openMain', target),
    close: () => invoke('close'),
    sync: () => invoke('sync'),
  });
})();
