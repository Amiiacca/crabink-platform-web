import React, { useState } from 'react';

export const SELLER_ONLY_HELP = 'This account stays for selling only if you like buying with privacy on another account labeled as client. This option can be disabled on settings.';

/**
 * A small "?" button with an explanation that shows on hover, keyboard focus or
 * tap, and hides on leave, blur or Escape. The text is always linked through
 * aria-describedby, so screen readers hear it even while it is hidden.
 */
export default function InfoTip({ id, text, label = 'What does this mean?' }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="info-tip" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button
        type="button"
        className="info-tip-button"
        aria-label={label}
        aria-describedby={id}
        aria-expanded={open}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      >
        ?
      </button>
      <span id={id} role="tooltip" className="info-tip-bubble" hidden={!open}>{text}</span>
    </span>
  );
}
