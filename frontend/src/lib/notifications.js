import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { adminApi, ordersApi } from '../api/client';
import { buildHash } from './router';
import { usePolling } from './usePolling';

/**
 * In-app notifications, built in the browser from endpoints the app already
 * uses (GET /api/orders, GET /api/orders/{id}/updates, GET /api/admin/disputes):
 * no new API, no push channel. Each check compares what the API says now with
 * what this browser saw last time (kept per user in localStorage), so the very
 * first check only sets a baseline and old activity never floods in.
 *
 *   Buyers and artists: new commission requests (artist side), sketch / WIP /
 *   revision-note updates from the other party, and payment milestones.
 *   Admins: newly opened disputes only, never order chatter.
 */
export const notificationConfig = {
  // Tests opt in explicitly so background polling never surprises their fetch mocks.
  enabled: process.env.NODE_ENV !== 'test',
  intervalMs: 15000,
};

const MAX_ITEMS = 30;
const stateKey = (userId) => `crabink:notifications:${userId}`;
const alertsKey = (userId) => `crabink:crab-alerts:${userId}`;

function readJson(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) ?? fallback : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode or full storage: notifications still work for this visit.
  }
}

export function loadCrabAlerts(userId) {
  return readJson(alertsKey(userId), true) !== false;
}

const firstName = (party, fallback) => party?.displayName || party?.username || fallback;
const shortBrief = (text = '') => (text.length > 60 ? `${text.slice(0, 57).trimEnd()}…` : text);

const UPDATE_COPY = {
  SKETCH: { title: 'Artist posted a sketch update!', kind: 'sketch' },
  WIP_PROGRESS: { title: 'Artist posted a work-in-progress update!', kind: 'wip' },
  BONUS_WIP: { title: 'Artist shared a bonus WIP!', kind: 'wip' },
  REVISION_NOTE: { title: 'New revision note from your commissioner', kind: 'revision' },
};

/** Updates the other party posted after `since` (ISO). The API lists oldest first. */
async function newUpdatesFor(order, me, since) {
  const first = await ordersApi.listUpdates(order.id, { limit: 100 });
  const pages = first?.pagination?.totalPages || 1;
  const latest = pages > 1 ? await ordersApi.listUpdates(order.id, { limit: 100, page: pages }) : first;
  return (latest?.items || []).filter((u) => u.authorId !== me && (!since || u.createdAt > since));
}

/**
 * Compares the order list with the last snapshot and returns new notifications.
 * Pure apart from fetching update lists for orders that changed.
 */
export async function diffOrders(orders, previous, me) {
  const found = [];
  for (const o of orders) {
    const before = previous[o.id];
    const iAmArtist = o.artistId === me;
    const other = iAmArtist ? firstName(o.parties?.client, 'A commissioner') : firstName(o.parties?.artist, 'Your artist');
    const at = o.updatedAt || o.createdAt;
    const base = { orderId: o.id, at, detail: shortBrief(o.briefSummary) };
    if (!before) {
      if (iAmArtist) {
        found.push({ ...base, id: `order:${o.id}`, kind: 'request', title: 'You have a new commission!', body: `${other} sent you a request.`, href: buildHash('orders', { id: o.id }) });
      }
      continue;
    }
    if (before.updatedAt === o.updatedAt) continue;

    if (iAmArtist && !before.depositPaid && o.depositPaid) {
      found.push({ ...base, id: `deposit:${o.id}`, kind: 'payment', title: 'Deposit paid: time to sketch!', body: `${other} paid the deposit.`, href: buildHash('orders', { id: o.id }) });
    }
    if (iAmArtist && !before.finalPaid && o.finalPaid) {
      found.push({ ...base, id: `final:${o.id}`, kind: 'payment', title: 'Final payment received!', body: `${other} paid the rest. Nice work.`, href: buildHash('orders', { id: o.id }) });
    }
    if (!iAmArtist && before.status !== 'AWAITING_FINAL_PAYMENT' && o.status === 'AWAITING_FINAL_PAYMENT') {
      found.push({ ...base, id: `due:${o.id}`, kind: 'payment', title: 'Your final piece is ready!', body: `${other} finished it. Pay the final amount to unlock the files.`, href: buildHash('orders', { id: o.id }) });
    }
    // One order at a time keeps requests gentle.
    const updates = await newUpdatesFor(o, me, before.updatedAt);
    for (const u of updates) {
      const copy = UPDATE_COPY[u.updateType] || UPDATE_COPY.WIP_PROGRESS;
      found.push({
        ...base,
        id: `update:${u.id}`,
        kind: copy.kind,
        at: u.createdAt,
        title: copy.title,
        body: `${other} on “${shortBrief(o.briefSummary)}”`,
        detail: shortBrief(u.notes),
        href: buildHash('threads', { id: o.id }),
        thread: true,
      });
    }
  }
  return found;
}

export const ADMIN_DISPUTE_TITLE = 'A dispute has been opened and assigned to you, crab—handle this dispute, yay!';

export function disputeNotification(item) {
  const { dispute, parties } = item;
  const who = dispute.openedByUserId === parties?.artist?.id
    ? firstName(parties?.artist, 'The artist')
    : firstName(parties?.client, 'The commissioner');
  return {
    id: `dispute:${dispute.id}`,
    kind: 'dispute',
    orderId: dispute.orderId,
    at: dispute.createdAt,
    title: ADMIN_DISPUTE_TITLE,
    body: `${who} opened a dispute.`,
    detail: shortBrief(dispute.details),
    href: buildHash('disputes'),
  };
}

const NotificationsContext = createContext(null);

const EMPTY = { baseline: false, orders: {}, disputes: [], items: [] };

/**
 * Polls in the background while someone is signed in. Offers the list, unread
 * counts, the Crab pop-up preference, and the current pop-up (if any).
 */
export function NotificationsProvider({ user, children }) {
  const userId = user?.id || null;
  const isAdmin = user?.role === 'ADMIN';
  const [state, setState] = useState(EMPTY);
  const [crabAlerts, setCrabAlertsState] = useState(true);
  const [popup, setPopup] = useState(null);
  const stateRef = useRef(EMPTY);

  useEffect(() => {
    const saved = userId ? { ...EMPTY, ...readJson(stateKey(userId), {}) } : EMPTY;
    stateRef.current = saved;
    setState(saved);
    setCrabAlertsState(userId ? loadCrabAlerts(userId) : true);
    setPopup(null);
  }, [userId]);

  const commit = useCallback((next) => {
    stateRef.current = next;
    setState(next);
    if (userId) writeJson(stateKey(userId), next);
  }, [userId]);

  const announce = useCallback((fresh, prev, extra) => {
    const known = new Set(prev.items.map((i) => i.id));
    const added = fresh.filter((n) => !known.has(n.id)).map((n) => ({ ...n, read: false }));
    commit({ ...prev, ...extra, baseline: true, items: [...added, ...prev.items].slice(0, MAX_ITEMS) });
    if (added.length > 0) setPopup({ item: added[0], more: added.length - 1, key: added[0].id });
  }, [commit]);

  const check = useCallback(async () => {
    if (!userId) return;
    const prev = stateRef.current;
    if (isAdmin) {
      const res = await adminApi.listDisputes({ status: 'OPEN', limit: 50 });
      const items = res?.items || [];
      const ids = items.map((i) => i.dispute.id);
      // An admin's first look still lists disputes that are waiting, so nothing slips by.
      const fresh = items.filter((i) => !prev.disputes.includes(i.dispute.id)).map(disputeNotification);
      if (stateRef.current !== prev) return; // signed out or reset meanwhile
      announce(fresh, prev, { disputes: [...new Set([...prev.disputes, ...ids])].slice(-200) });
      return;
    }
    const res = await ordersApi.list({ role: 'all', limit: 50 });
    const orders = res?.items || [];
    const fresh = prev.baseline ? await diffOrders(orders, prev.orders, userId) : [];
    if (stateRef.current !== prev) return;
    const snapshot = Object.fromEntries(orders.map((o) => [o.id, {
      updatedAt: o.updatedAt, status: o.status, depositPaid: o.depositPaid, finalPaid: o.finalPaid,
    }]));
    announce(fresh, prev, { orders: { ...prev.orders, ...snapshot } });
  }, [userId, isAdmin, announce]);

  const enabled = Boolean(userId) && notificationConfig.enabled;
  useEffect(() => {
    if (enabled) check().catch(() => {});
  }, [enabled, check]);
  usePolling(check, { interval: notificationConfig.intervalMs, enabled });

  const markRead = useCallback((match) => {
    const prev = stateRef.current;
    if (!prev.items.some((i) => !i.read && match(i))) return;
    commit({ ...prev, items: prev.items.map((i) => (match(i) ? { ...i, read: true } : i)) });
  }, [commit]);

  const setCrabAlerts = useCallback((on) => {
    setCrabAlertsState(on);
    if (userId) writeJson(alertsKey(userId), on);
    if (!on) setPopup(null);
  }, [userId]);

  const value = useMemo(() => {
    const unread = state.items.filter((i) => !i.read);
    return {
      enabled: Boolean(userId),
      items: state.items,
      unreadCount: unread.length,
      threadsUnread: unread.some((i) => i.thread),
      crabAlerts,
      setCrabAlerts,
      popup: crabAlerts ? popup : null,
      dismissPopup: () => setPopup(null),
      markRead: (id) => markRead((i) => i.id === id),
      markAllRead: () => markRead(() => true),
      markOrderRead: (orderId) => markRead((i) => i.orderId === orderId && i.kind !== 'dispute'),
      checkNow: () => check().catch(() => {}),
    };
  }, [state.items, userId, crabAlerts, setCrabAlerts, popup, markRead, check]);

  return <NotificationsContext.Provider value={value}>{children}</NotificationsContext.Provider>;
}

const OFF = {
  enabled: false, items: [], unreadCount: 0, threadsUnread: false, crabAlerts: true, setCrabAlerts: () => {},
  popup: null, dismissPopup: () => {}, markRead: () => {}, markAllRead: () => {}, markOrderRead: () => {}, checkNow: () => {},
};

export function useNotifications() {
  return useContext(NotificationsContext) || OFF;
}
