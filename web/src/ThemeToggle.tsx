import { useSyncExternalStore } from 'react';
import { Moon, Sun } from 'lucide-react';
import { currentTheme, subscribeTheme, toggleTheme } from './theme.ts';

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribeTheme, currentTheme);
  const label = theme === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환';
  return <button type="button" className="btn" title={label} aria-label={label} onClick={toggleTheme}
    onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}>
    {theme === 'dark' ? <Sun /> : <Moon />}
  </button>;
}
