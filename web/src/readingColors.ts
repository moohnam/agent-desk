import { useSyncExternalStore } from 'react';
import { currentTheme, subscribeTheme } from './theme.ts';

export const schemes = {
  default: '기본', rose: 'Rosé Pine', nord: 'Nord', catppuccin: 'Catppuccin',
  dracula: 'Dracula', gruvbox: 'Gruvbox', tokyo: 'Tokyo Night', solarized: 'Solarized',
};
type Scheme = keyof typeof schemes;
type Preset = Exclude<Scheme, 'default'>;
type Theme = ReturnType<typeof currentTheme>;

export const groups = {
  '제목': { h1: '큰 제목', h2: '중간 제목', h3: '작은 제목' },
  '본문': { text: '글자', muted: '보조 글자', bold: '굵게', italic: '기울임', strike: '취소선' },
  '인용문': { quote: '글자', quoteBg: '배경', quoteLine: '왼쪽 선' },
  '링크': { link: '기본 링크', hover: '마우스 오버' },
  '코드': { inline: '인라인 글자', inlineBg: '인라인 배경', code: '블록 글자', codeBg: '블록 배경', codeLine: '블록 테두리' },
  '코드 문법': { keyword: '키워드', literal: '값과 문자열', comment: '주석' },
  '목록과 표': { bullet: '불릿', number: '번호', header: '표 머리글', headerBg: '머리글 배경', grid: '표 테두리' },
  '구분': { rule: '수평선', card: '카드 배경', cardLine: '카드 테두리' },
};

// Adapt each palette to the existing Desk surfaces. Resolve derived colors once,
// so editing a single role never changes another role implicitly.
function palette(text:string, muted:string, title:string, emphasis:string, link:string, surface:string, tint:string, line:string) {
  return {
    h1:title, h2:title, h3:link, text, muted, bold:emphasis, italic:link, strike:muted,
    quote:text, quoteBg:tint, quoteLine:title, link, hover:emphasis,
    inline:emphasis, inlineBg:tint, code:text, codeBg:surface, codeLine:line,
    keyword:emphasis, literal:link, comment:muted,
    bullet:title, number:link, header:title, headerBg:tint, grid:line,
    rule:line, card:surface, cardLine:line,
  };
}
type Colors = ReturnType<typeof palette>;
export type Role = keyof Colors;
const presets: Record<Theme, Record<Preset, Colors>> = {
  light: {
    rose: palette('#483e55','#71647c','#913956','#90363b','#216077','#fffaf3','#f6ebe9','#dacdd0'),
    nord: palette('#2e3440','#526077','#295e78','#704977','#275b86','#f8fafc','#e7eff6','#c4d1df'),
    catppuccin: palette('#4c4f69','#656881','#6041ad','#a52058','#2357a8','#faf9ff','#efebfb','#d2cce3'),
    dracula: palette('#282a36','#64647c','#6336a2','#a31969','#006779','#fcfaff','#f1eafe','#d8cde7'),
    gruvbox: palette('#3c3836','#68594c','#894300','#9d2419','#096451','#fffbef','#f6ecd3','#d8c6a9'),
    tokyo: palette('#343b58','#575f7c','#3454aa','#844382','#135f86','#f8faff','#e8edfc','#ccd4ed'),
    solarized: palette('#374f58','#526772','#00689a','#974000','#006d67','#fffdf4','#f3eedc','#d6cfb7'),
  },
  dark: {
    rose: palette('#e0def4','#aba7c3','#ebbcba','#f394ae','#9ccfd8','#232136','#30283e','#50465f'),
    nord: palette('#eceff4','#aebed2','#88c0d0','#ebcb8b','#a3beee','#242936','#2e3746','#49586b'),
    catppuccin: palette('#cdd6f4','#a6adc8','#b4befe','#f5c2e7','#89dceb','#1e1e2e','#302c46','#504c67'),
    dracula: palette('#f8f8f2','#b6b5cf','#bd93f9','#ff79c6','#8be9fd','#282a36','#352d49','#564a69'),
    gruvbox: palette('#ebdbb2','#c0ae93','#fabd2f','#fe9270','#8ecbb2','#282828','#383229','#605442'),
    tokyo: palette('#c0caf5','#a5b0ce','#82acff','#bb9af7','#7dcfff','#1a1b26','#262f46','#404f70'),
    solarized: palette('#cad9d9','#9db3b7','#64b5ee','#e8b454','#5bcebf','#002b36','#073642','#365860'),
  },
};
const prefix = 'agent-desk.reading.colors.';
const temporary = new Map<string,string>();
const listeners = new Set<() => void>();
function notify() { listeners.forEach(fn => fn()); }
if (typeof window !== 'undefined') window.addEventListener('storage', e => {
  if (e.key === null) temporary.clear();
  else if (e.key.startsWith(prefix)) temporary.delete(e.key);
  else return;
  notify();
});
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function read(key: string) {
  try { return localStorage.getItem(key) ?? ''; } catch { return ''; }
}
function overrides(raw:string, base:Colors) {
  const result: Partial<Colors> = {};
  try {
    const saved = JSON.parse(raw || '{}');
    for (const role of Object.keys(base) as Role[]) {
      const value = saved?.[role];
      if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) result[role] = value;
    }
  } catch { /* Ignore malformed stored values. */ }
  return result;
}
export function useColors(scheme: Scheme) {
  const theme = useSyncExternalStore(subscribeTheme, currentTheme);
  const key = prefix + scheme + '.' + theme;
  const snapshot = () => temporary.has(key) ? '!' + temporary.get(key) : '=' + read(key);
  const raw = useSyncExternalStore(subscribe, snapshot);
  if (scheme === 'default') return null;
  const base = presets[theme][scheme];
  const unsaved = raw.startsWith('!');
  const changes = overrides(raw.slice(1), base);
  function edit(role?: Role, value?: string) {
    const next = overrides(temporary.get(key) ?? read(key), base);
    if (role && value && value !== base[role]) next[role] = value;
    else if (role) delete next[role];
    const data = role && Object.keys(next).length ? JSON.stringify(next) : '';
    try {
      if (data) localStorage.setItem(key, data);
      else localStorage.removeItem(key);
      temporary.delete(key);
    } catch { temporary.set(key,data); }
    notify();
  }
  return { theme, changes, colors: { ...base, ...changes }, edit, unsaved };
}
