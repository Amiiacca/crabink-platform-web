import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { leaveTo, setLeaveGuard } from '../lib/router';

export const DISCARD_QUESTION = 'Uncommitted changes, discard all?';

/**
 * While `dirty`, leaving (another page, another Settings section, Back) is held
 * and the user is asked first. Closing or reloading the tab gets the browser's
 * own prompt. Returns the dialog to render (or null).
 */
export function useLeaveGuard(dirty) {
  const [pending, setPending] = useState(null);

  useEffect(() => {
    if (!dirty) return undefined;
    const remove = setLeaveGuard((next) => {
      setPending(next);
      return false;
    });
    const onBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = ''; // older browsers need a value to show their prompt
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      remove();
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [dirty]);

  if (pending === null) return null;
  return (
    <DiscardDialog
      onStay={() => setPending(null)}
      onDiscard={() => {
        const target = pending;
        setPending(null);
        leaveTo(target);
      }}
    />
  );
}

function DiscardDialog({ onStay, onDiscard }) {
  const stayRef = useRef(null);
  const boxRef = useRef(null);

  useEffect(() => {
    const opener = document.activeElement;
    stayRef.current?.focus();
    return () => {
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, []);

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onStay();
    } else if (e.key === 'Tab') {
      // Two buttons: keep focus inside the dialog.
      const items = [...boxRef.current.querySelectorAll('button')];
      const at = items.indexOf(document.activeElement);
      e.preventDefault();
      items[(at + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
    }
  }

  return createPortal(
    <div className="leave-guard-root">
      <div className="leave-guard-backdrop" aria-hidden="true" onMouseDown={onStay} />
      <div
        ref={boxRef}
        className="leave-guard"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="leave-guard-title"
        aria-describedby="leave-guard-text"
        onKeyDown={onKeyDown}
      >
        <h2 id="leave-guard-title" className="h3-subheading">{DISCARD_QUESTION}</h2>
        <p id="leave-guard-text" className="caption">
          You changed something in Settings without pressing Save changes. Leaving now throws those edits away.
        </p>
        <div className="leave-guard-actions">
          <button ref={stayRef} type="button" className="btn btn-secondary" onClick={onStay}>Continue editing</button>
          <button type="button" className="btn btn-danger" onClick={onDiscard}>Yes, discard</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
