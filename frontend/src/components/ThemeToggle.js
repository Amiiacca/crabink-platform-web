import React from 'react';
import { useTheme } from '../lib/theme';

/**
 * Header light/dark switch. Shows a moon in light mode and a sun in dark mode;
 * CSS rotates and scales between them (index.css, .theme-toggle).
 */
export default function ThemeToggle() {
  const [theme, toggle] = useTheme();
  const dark = theme === 'dark';
  const action = dark ? 'Switch to light mode' : 'Switch to dark mode';

  return (
    <button
      type="button"
      className={`theme-toggle ${dark ? 'is-dark' : ''}`}
      role="switch"
      aria-checked={dark}
      aria-label="Dark mode"
      title={action}
      onClick={toggle}
    >
      <svg className="icon-moon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path fill="currentColor" d="M20.6 14.6A8.6 8.6 0 0 1 9.4 3.4a.6.6 0 0 0-.8-.7A9.6 9.6 0 1 0 21.3 15.4a.6.6 0 0 0-.7-.8Z" />
        <path fill="#F7C948" d="M16.5 5.2l.5 1.2 1.2.5-1.2.5-.5 1.2-.5-1.2-1.2-.5 1.2-.5ZM19.6 9.6l.3.7.7.3-.7.3-.3.7-.3-.7-.7-.3.7-.3Z" />
      </svg>
      <svg className="icon-sun" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <g className="rays" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6" />
        </g>
        <circle cx="12" cy="12" r="4.6" fill="currentColor" />
      </svg>
    </button>
  );
}
