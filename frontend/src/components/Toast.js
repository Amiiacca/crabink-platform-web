import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Crab } from './Art';

const DURATION = { success: 5000, info: 5000, error: 8000 };
const LEAVE_MS = 380; // slide out (220ms) + collapse (160ms); keep in sync with index.css
const MAX_VISIBLE = 4;

const ERROR_TITLES = {
  0: 'Can’t reach CrabInk',
  401: 'Please sign in again',
  403: 'That isn’t allowed',
  404: 'We couldn’t find that',
  409: 'That didn’t go through',
  413: 'That’s too large',
  422: 'Please check a few things',
  429: 'Slow down a little',
};

/** Turns an ApiError (or any Error / string) into toast fields. */
export function describeError(err) {
  if (!err || typeof err === 'string') return { title: 'Something went wrong', message: err || '' };
  const details = Array.isArray(err.details)
    ? err.details.slice(0, 4).map((d) => (d.field ? `${d.field}: ${d.issue}` : String(d.issue || d)))
    : [];
  return {
    title: ERROR_TITLES[err.status] || 'Something went wrong',
    message: err.message || '',
    details,
    meta: err.status ? `Error ${err.status}${err.code ? ` · ${err.code}` : ''}` : null,
  };
}

const ToastContext = createContext(null);

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>');
  return ctx;
}

const ICONS = {
  success: <path d="m6 12.5 4 4 8-9" />,
  error: <><path d="M12 7v6" /><path d="M12 17h.01" /></>,
  info: <><path d="M12 11v6" /><path d="M12 7h.01" /></>,
};

function ToastItem({ toast, onDismiss }) {
  const { id, variant, title, message, details = [], meta, celebrate, duration, leaving } = toast;
  const [paused, setPaused] = useState(false);
  const timer = useRef(null);
  const remaining = useRef(duration);
  const startedAt = useRef(0);

  // A JS timer (not the bar's animation) decides when to leave, so reduced-motion
  // users and test environments get the same timing. Hover or focus pauses both.
  useEffect(() => {
    if (leaving || paused || !duration) return undefined;
    startedAt.current = Date.now();
    timer.current = setTimeout(() => onDismiss(id), remaining.current);
    return () => {
      clearTimeout(timer.current);
      remaining.current -= Date.now() - startedAt.current;
    };
  }, [id, leaving, paused, duration, onDismiss]);

  return (
    <div className={`toast-slot ${leaving ? 'leaving' : ''}`}>
      <div
        className={`toast toast-${variant} ${paused ? 'paused' : ''}`}
        role={variant === 'error' ? 'alert' : 'status'}
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        onFocus={() => setPaused(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setPaused(false);
        }}
      >
        <span className={`toast-icon ${celebrate ? 'crab' : ''}`} aria-hidden="true">
          {celebrate ? <Crab size={30} /> : (
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
              {ICONS[variant]}
            </svg>
          )}
        </span>
        <div className="toast-body">
          {title && <strong className="toast-title">{title}</strong>}
          {message && <p className="toast-message">{message}</p>}
          {details.length > 0 && (
            <ul className="toast-details">{details.map((d) => <li key={d}>{d}</li>)}</ul>
          )}
          {meta && <span className="toast-meta">{meta}</span>}
        </div>
        <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => onDismiss(id)}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
        {duration > 0 && (
          <span className="toast-progress" aria-hidden="true">
            <span style={{ animationDuration: `${duration}ms` }} />
          </span>
        )}
      </div>
    </div>
  );
}

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const nextId = useRef(1);
  const removals = useRef(new Map());

  const dismiss = useCallback((id) => {
    if (removals.current.has(id)) return; // already sliding out
    setToasts((list) => list.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
    removals.current.set(id, setTimeout(() => {
      removals.current.delete(id);
      setToasts((list) => list.filter((t) => t.id !== id));
    }, LEAVE_MS));
  }, []);

  useEffect(() => {
    const pending = removals.current;
    return () => pending.forEach((t) => clearTimeout(t));
  }, []);

  const show = useCallback((options) => {
    const id = nextId.current;
    nextId.current += 1;
    const variant = ['success', 'error', 'info'].includes(options.variant) ? options.variant : 'info';
    const toast = { duration: DURATION[variant], ...options, variant, id, leaving: false };
    setToasts((list) => [...list, toast]);
    return id;
  }, []);

  // Keep the stack short: the oldest toasts slide out when too many pile up.
  useEffect(() => {
    const visible = toasts.filter((t) => !t.leaving);
    visible.slice(0, Math.max(0, visible.length - MAX_VISIBLE)).forEach((t) => dismiss(t.id));
  }, [toasts, dismiss]);

  const api = useMemo(() => {
    const text = (variant) => (message, opts = {}) => show({ ...opts, variant, message });
    return {
      show,
      dismiss,
      success: text('success'),
      info: text('info'),
      /** Accepts an ApiError, Error or string; `opts.title` overrides the friendly title. */
      error: (err, opts = {}) => {
        const described = describeError(err);
        return show({ ...described, ...opts, title: opts.title || described.title, variant: 'error' });
      },
    };
  }, [show, dismiss]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      {createPortal(
        <section className="toast-viewport" aria-label="Notifications" aria-live="polite" aria-relevant="additions">
          {toasts.map((t) => <ToastItem key={t.id} toast={t} onDismiss={dismiss} />)}
        </section>,
        document.body,
      )}
    </ToastContext.Provider>
  );
}
