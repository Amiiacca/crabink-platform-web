import { useEffect, useState } from 'react';

// Tiny hash router: keeps Back/Forward and deep links working without a dependency.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGES = new Set([
  'home', 'commissions', 'artist', 'orders', 'threads', 'profile', 'settings', 'apply', 'signin', 'signup',
  'disputes',
]);

export function parseHash(hash) {
  const [path, qs = ''] = hash.replace(/^#\/?/, '').split('?');
  const [page = '', rawId = ''] = path.split('/');
  // Ids end up in request paths, so anything that is not a UUID is dropped here.
  const id = UUID.test(rawId) ? rawId.toLowerCase() : null;
  const params = Object.fromEntries(new URLSearchParams(qs));
  // Funds live in Settings now; old #/funds links (and bookmarks) open that
  // section instead of falling through to Home like an unknown page would.
  if (page === 'funds') return { name: 'settings', id: null, params: { ...params, section: 'funds' } };
  const name = PAGES.has(page) ? page : 'home';
  if (name === 'artist' && !id) return { name: 'commissions', id: null, params: {} };
  return { name, id, params };
}

export function buildHash(name, { id, params } = {}) {
  const query = new URLSearchParams(
    Object.entries(params || {}).filter(([, value]) => value),
  ).toString();
  const path = name === 'home' ? '' : [name, id].filter(Boolean).join('/');
  return `#/${path}${query ? `?${query}` : ''}`;
}

export function navigate(name, options) {
  window.location.hash = buildHash(name, options);
}

// ---------------------------------------------------------------------------
// Leave guard: a page with unsaved edits (Settings) can hold a navigation
// before the route changes, so the page and its drafts stay mounted.
// ---------------------------------------------------------------------------
let leaveGuard = null;
let currentHash = typeof window === 'undefined' ? '' : window.location.hash;
let bypassGuard = false;

/**
 * While set, every hash change asks `guard(nextHash)` first; returning false
 * keeps the current page (the address bar is put back). Returns a remover.
 */
export function setLeaveGuard(guard) {
  leaveGuard = guard;
  return () => {
    if (leaveGuard === guard) leaveGuard = null;
  };
}

/** Goes to `hash` without asking the guard (after the user chose to discard). */
export function leaveTo(hash) {
  if (hash === window.location.hash) return;
  bypassGuard = true;
  window.location.hash = hash;
}

export function useRoute() {
  const [route, setRoute] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    currentHash = window.location.hash;
    const onChange = () => {
      const next = window.location.hash;
      const bypass = bypassGuard;
      bypassGuard = false;
      if (!bypass && leaveGuard && next !== currentHash && leaveGuard(next) === false) {
        // Undo the address change in place: no new history entry, no re-render.
        window.history.replaceState(window.history.state, '', currentHash || `${window.location.pathname}${window.location.search}`);
        return;
      }
      currentHash = next;
      setRoute(parseHash(next));
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}
