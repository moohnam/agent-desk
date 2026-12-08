type Theme = 'light' | 'dark';
const KEY = 'agent-desk.theme';
const CHANGE = 'desk-theme-changed';
let preference: Theme | null = null;
let system: MediaQueryList;

function readPreference(): Theme | null {
  try {
    const value = localStorage.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch { return null; }
}

function apply() {
  document.documentElement.dataset.theme = preference ?? (system.matches ? 'dark' : 'light');
  window.dispatchEvent(new Event(CHANGE));
}

export function initializeTheme() {
  preference = readPreference();
  system = matchMedia('(prefers-color-scheme: dark)');
  apply();
  system.addEventListener('change', apply);
  window.addEventListener('storage', event => {
    if (event.key !== KEY && event.key !== null) return;
    preference = readPreference();
    apply();
  });
}

export const currentTheme = (): Theme => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
export function subscribeTheme(listener: () => void) {
  window.addEventListener(CHANGE, listener);
  return () => window.removeEventListener(CHANGE, listener);
}
export function toggleTheme() {
  preference = currentTheme() === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem(KEY, preference); } catch { /* Keep the choice for this page. */ }
  apply();
}
