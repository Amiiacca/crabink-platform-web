import React, { useEffect, useRef, useState } from 'react';
import { useNotifications } from '../lib/notifications';
import { buildHash, navigate } from '../lib/router';
import { usePresence } from '../lib/usePresence';
import { Avatar, Crab } from './Art';
import LimitNote from './LimitNote';
import { NotificationBell } from './Notifications';
import ThemeToggle from './ThemeToggle';

export function SearchForm({ initial = '', className, placeholder, label, inputId = 'site-search' }) {
  const [text, setText] = useState(initial);
  useEffect(() => setText(initial), [initial]);
  return (
    <form
      className={className}
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        navigate('commissions', { params: { q: text.trim() } });
      }}
    >
      <input
        id={inputId}
        type="search"
        value={text}
        maxLength={200}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
      />
      <button type="submit">Search</button>
      <LimitNote htmlFor={inputId} floating />
    </form>
  );
}

function ProfileMenu({ identity, onLogout, route }) {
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
    // Start on the page you are on (if it is in the menu), otherwise the first item.
    const items = wrapRef.current?.querySelector('[role="menu"]');
    (items?.querySelector('[aria-current="page"]') || items?.querySelector('[role="menuitem"]'))?.focus();
    return () => document.removeEventListener('mousedown', onPointer);
  }, [open]);

  function onKeyDown(e) {
    if (!open) return;
    if (e.key === 'Escape') {
      setOpen(false);
      buttonRef.current?.focus({ preventScroll: true });
    } else if (e.key === 'Tab') {
      setOpen(false);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = [...wrapRef.current.querySelectorAll('[role="menuitem"]')];
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const at = items.indexOf(document.activeElement);
      items[(at + step + items.length) % items.length].focus();
    }
  }

  function choose(action) {
    setOpen(false);
    action();
  }

  /** A menu item for a page; it is marked current only while you are on that page. */
  const pageItem = (name, label, className = '') => {
    const current = route.name === name;
    return (
      <button
        type="button"
        role="menuitem"
        className={`${className} ${current ? 'is-current' : ''}`.trim() || undefined}
        aria-current={current ? 'page' : undefined}
        onClick={() => choose(() => navigate(name))}
      >
        {label}
      </button>
    );
  };

  return (
    // Keyboard handling for the menu lives on the wrapper so it covers button and items.
    <div className="profile-menu" ref={wrapRef} onKeyDown={onKeyDown} role="presentation">
      <button
        ref={buttonRef}
        type="button"
        className="pfp-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account menu for ${identity.name}`}
        onClick={() => setOpen((v) => !v)}
      >
        <Avatar avatar={identity.avatar} name={identity.username} size={42} />
      </button>
      {mounted && (
        // While closing it only fades out: inert and hidden from assistive tech.
        <div className={`profile-dropdown ${closing ? 'is-closing' : ''}`.trim()} aria-hidden={closing || undefined} inert={closing || undefined}>
          <div className="profile-dropdown-head">
            <Avatar avatar={identity.avatar} name={identity.username} size={48} />
            <div>
              <strong>{identity.name}</strong>
              <div className="caption">@{identity.username}</div>
              <span className="chip chip-peach">{identity.role}</span>
            </div>
          </div>
          <div role="menu" aria-label="Account">
            {pageItem('profile', 'Profile')}
            {pageItem('settings', 'Settings')}
            <button type="button" role="menuitem" className="menu-logout" onClick={() => choose(onLogout)}>Log out</button>
            <div className="menu-divider" role="separator" />
            {pageItem('orders', 'My Orders', 'menu-orders')}
          </div>
        </div>
      )}
    </div>
  );
}

/** Chat bubble: opens Threads, where each order is a conversation with the buyer or seller. */
function ThreadsButton({ route }) {
  const current = route.name === 'threads';
  const { threadsUnread } = useNotifications();
  return (
    <a
      className={`icon-button threads-button ${current ? 'is-current' : ''}`.trim()}
      href={buildHash('threads')}
      aria-label={threadsUnread ? 'Threads, new messages' : 'Threads'}
      title="Threads: your conversations"
      aria-current={current ? 'page' : undefined}
    >
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
        <path
          d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path d="M7.5 9h9M7.5 12.5h6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
      {threadsUnread && <span className="icon-badge" aria-hidden="true">!</span>}
    </a>
  );
}

export default function Header({ route, user, identity, checkingSession, onLogout }) {
  // Opening an order or its thread counts as reading what was new there.
  const { markOrderRead } = useNotifications();
  const openOrderId = (route.name === 'threads' || route.name === 'orders') ? route.id : null;
  useEffect(() => {
    if (openOrderId) markOrderRead(openOrderId);
  }, [openOrderId, markOrderRead]);

  const link = (name, label, names = [name]) => (
    <a
      className={`nav-link ${names.includes(route.name) ? 'active' : ''}`}
      aria-current={names.includes(route.name) ? 'page' : undefined}
      href={buildHash(name)}
    >
      {label}
    </a>
  );

  return (
    <header className="topbar">
      <div className="topbar-inner">
        {/* Left: brand and navigation. Center: search. Right: theme switch and account. */}
        <div className="topbar-left">
          <a className="brand" href={buildHash('home')} aria-label="CrabInk home">
            <Crab size={38} />
            <span>CrabInk</span>
          </a>
          <nav className="nav-links" aria-label="Primary navigation">
            {link('home', 'Home')}
            {link('commissions', 'Commissions', ['commissions', 'artist'])}
            {user?.role === 'ADMIN' && link('disputes', 'Disputes')}
          </nav>
        </div>
        <SearchForm
          className="header-search"
          initial={route.name === 'commissions' ? route.params.q || '' : ''}
          placeholder="Search artists, styles, tiers"
          label="Search CrabInk"
        />
        <div className="account-slot">
          {!checkingSession && user && <ThreadsButton route={route} />}
          {!checkingSession && user && <NotificationBell route={route} />}
          <ThemeToggle />
          {checkingSession && <span className="caption">Loading…</span>}
          {!checkingSession && user && (
            <ProfileMenu identity={identity} onLogout={onLogout} route={route} />
          )}
          {!checkingSession && !user && (
            <>
              <a className="nav-link" href={buildHash('signin')}>Sign in</a>
              <a className="btn btn-pill-coral" href={buildHash('signup')}>Sign up</a>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
