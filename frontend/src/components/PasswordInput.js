import React, { useState } from 'react';

function EyeIcon({ crossed }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <path
        d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.8" />
      {crossed && <path d="M4 4l16 16" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />}
    </svg>
  );
}

/**
 * A password input with a show/hide eye button inside it. The button keeps one
 * name ("Show password", or `toggleLabel`) and reports its state with
 * aria-pressed, so screen readers hear "Show password, toggle button, pressed".
 * Every other prop goes to the <input>.
 */
export default function PasswordInput({ id, className = 'input', toggleLabel = 'Show password', disabled, ...input }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="password-field">
      <input
        id={id}
        className={className}
        type={shown ? 'text' : 'password'}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        disabled={disabled}
        {...input}
      />
      <button
        type="button"
        className="password-toggle"
        aria-label={toggleLabel}
        aria-pressed={shown}
        aria-controls={id}
        title={shown ? 'Hide' : 'Show'}
        disabled={disabled}
        onClick={() => setShown((v) => !v)}
      >
        <EyeIcon crossed={shown} />
      </button>
    </div>
  );
}
