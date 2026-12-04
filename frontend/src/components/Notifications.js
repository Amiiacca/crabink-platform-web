import React, { useEffect, useRef, useState } from 'react';
import { useNotifications } from '../lib/notifications';
import { usePresence } from '../lib/usePresence';
import { Crab } from './Art';

const KIND_ICON = { request: '🦀', sketch: '✏️', wip: '🎨', revision: '📝', payment: '💸', dispute: '⚖️' };

function when(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const mins = Math.round((Date.now() - t) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** "9+" past nine; the badge text for a count. */
export const badgeText = (n) => (n > 9 ? '9+' : String(n));

/** The Crab pop-up switch, used in the bell popover and in Settings. */
export function CrabAlertsSwitch({ id = 'crab-alerts' }) {
  const { crabAlerts, setCrabAlerts } = useNotifications();
  return (
    <label className="switch-row" htmlFor={id}>
      <span>
        <strong>Crab pop-up alerts</strong>
        <span className="caption">
          {crabAlerts ? 'A crab pops up in the corner when something new happens.' : 'Off: only the badges on the bell and Threads.'}
        </span>
      </span>
      <span className="switch">
        <input id={id} type="checkbox" role="switch" checked={crabAlerts} onChange={(e) => setCrabAlerts(e.target.checked)} />
        <span className="switch-track" aria-hidden="true" />
      </span>
    </label>
  );
}

/** Header bell: unread badge, and a popover with recent notifications. */
export function NotificationBell({ route }) {
  const n = useNotifications();
  const [open, setOpen] = useState(false);
  const { mounted, closing } = usePresence(open);
  const wrapRef = useRef(null);
  const buttonRef = useRef(null);

  useEffect(() => setOpen(false), [route]);
  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (e) => {
      if (!wrapRef.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    return () => document.removeEventListener('mousedown', onPointer);
  }, [open]);

  const label = n.unreadCount > 0
    ? `Notifications, ${n.unreadCount} unread`
    : 'Notifications';

  return (
    <div
      className="notify-wrap"
      ref={wrapRef}
      role="presentation"
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          setOpen(false);
          buttonRef.current?.focus({ preventScroll: true });
        }
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className={`icon-button notify-button ${open ? 'is-current' : ''}`.trim()}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Notifications"
        onClick={() => setOpen((v) => !v)}
      >
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
          <path
            d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15L6 16z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <path d="M10 20.5a2.2 2.2 0 0 0 4 0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
        {n.unreadCount > 0 && (
          <span className="icon-badge" aria-hidden="true">{n.crabAlerts ? badgeText(n.unreadCount) : '!'}</span>
        )}
      </button>
      {mounted && (
        <div
          className={`notify-popover ${closing ? 'is-closing' : ''}`.trim()}
          role="dialog"
          aria-label="Notifications"
          aria-hidden={closing || undefined}
          inert={closing || undefined}
        >
          <div className="notify-head">
            <strong>Notifications</strong>
            {n.unreadCount > 0 && (
              <button type="button" className="btn btn-tertiary btn-sm" onClick={n.markAllRead}>Mark all as read</button>
            )}
          </div>
          {n.items.length === 0 ? (
            <p className="notify-empty caption">All quiet on the beach. New activity shows up here.</p>
          ) : (
            <ul className="notify-list">
              {n.items.map((item) => (
                <li key={item.id}>
                  <a
                    href={item.href}
                    className={`notify-item ${item.read ? '' : 'is-unread'}`.trim()}
                    onClick={() => {
                      n.markRead(item.id);
                      setOpen(false);
                    }}
                  >
                    <span className="notify-icon" aria-hidden="true">{KIND_ICON[item.kind] || '🦀'}</span>
                    <span className="notify-text">
                      <strong>{item.title}</strong>
                      <span>{item.body}</span>
                      {item.detail && <span className="caption notify-detail">{item.detail}</span>}
                      <span className="caption">{when(item.at)}{item.read ? '' : ' · new'}</span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          )}
          <div className="notify-foot">
            <CrabAlertsSwitch id="crab-alerts-popover" />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Bottom-right crab with a speech bubble. It stays until opened or dismissed;
 * the shake only plays when motion is allowed (see index.css).
 */
export function CrabAlert() {
  const { popup, dismissPopup, markRead } = useNotifications();
  if (!popup) return null;
  const { item, more } = popup;
  const open = () => {
    markRead(item.id);
    dismissPopup();
    window.location.hash = item.href;
  };
  return (
    <aside className="crab-alert" role="status" aria-live="polite" aria-label="New notification" key={popup.key}>
      <div className="crab-alert-bubble">
        <button type="button" className="crab-alert-close" aria-label="Dismiss notification" onClick={dismissPopup}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
        <strong>{item.title}</strong>
        {item.body && <span>{item.body}</span>}
        {more > 0 && <span className="caption">and {more} more in your notifications</span>}
        <button type="button" className="btn btn-primary btn-sm" onClick={open}>Open</button>
      </div>
      <button type="button" className="crab-alert-crab" aria-label={`Open: ${item.title}`} onClick={open}>
        <Crab size={64} />
      </button>
    </aside>
  );
}
