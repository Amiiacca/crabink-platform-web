import { useCallback, useEffect, useState } from 'react';

// Light / dark theme, stored per browser. public/index.html applies the saved
// theme before the first paint (no flash); this keeps React in step with it.
export const THEME_KEY = 'crabink:theme';
const THEME_COLORS = { light: '#FFFBF5', dark: '#1E1430' }; // matches --header-bg

const valid = (t) => t === 'light' || t === 'dark';

/** The current theme: the <html> attribute, else the saved choice, else light. */
export function readTheme() {
  const attr = document.documentElement.getAttribute('data-theme');
  if (valid(attr)) return attr;
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    if (valid(saved)) return saved;
  } catch {
    // Storage blocked (private mode, policies): fall back to light.
  }
  return 'light';
}

function paint(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[theme]);
}

/** [theme, toggle]: toggling repaints at once and remembers the choice. */
export function useTheme() {
  const [theme, setTheme] = useState(readTheme);

  useEffect(() => {
    paint(theme);
  }, [theme]);

  // Another tab changed the theme: follow it.
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === THEME_KEY && valid(e.newValue)) setTheme(e.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const toggle = useCallback(() => {
    setTheme((current) => {
      const next = current === 'dark' ? 'light' : 'dark';
      try {
        window.localStorage.setItem(THEME_KEY, next);
      } catch {
        // Not remembered, but still applied for this visit.
      }
      return next;
    });
  }, []);

  return [theme, toggle];
}
