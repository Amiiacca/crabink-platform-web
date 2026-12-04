import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatCents, ordersApi } from '../api/client';
import { ACTIVE_STATUSES, UPDATE_TYPES, formatWhen, statusChip, statusLabel } from '../lib/orders';
import { buildHash } from '../lib/router';
import { safeHttpUrl, safeImageSrc } from '../lib/url';
import { ORDER_LIST_POLL_MS, ORDER_POLL_MS, usePolling } from '../lib/usePolling';
import { Avatar } from './Art';
import CheckoutDialog from './CheckoutDialog';
import ErrorBanner from './ErrorBanner';
import { ZoomableImage } from './Lightbox';
import {
  ArtistUpdateBox, DRAWER_MS, FeedbackBox, FinalFileView, OrderDrawer, OrderWorkspace, PartyName,
} from './OrdersView';
import { useToast } from './Toast';

const shortId = (id) => String(id).slice(0, 8);
const byRecent = (a, b) => new Date(b.updatedAt) - new Date(a.updatedAt);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Orders whose contract is still running: the thread shows its payment / sketch actions. */
export const OPEN_STATUSES = ['PENDING_DEPOSIT', 'SKETCH_REVIEW', 'IN_PROGRESS', 'AWAITING_FINAL_PAYMENT'];

/** The other person on an order, from the signed-in user's side. */
export function counterpartOf(order, userId) {
  const iAmArtist = order.artistId === userId;
  return {
    party: iAmArtist ? order.parties?.client : order.parties?.artist,
    fallback: iAmArtist ? 'Your commissioner' : 'Your artist',
    relation: iAmArtist ? 'Commissioner' : 'Artist',
  };
}

function shortWhen(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * Threads: every order is a conversation with its buyer or seller. The list sits
 * on the left; the chosen conversation in the middle, with the composer on the
 * right. Shared pictures are tucked into a Media panel until asked for, and
 * Order details opens on top of the thread instead of leaving it.
 */
export default function ThreadsView({ currentUser, orderId }) {
  const [orders, setOrders] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await ordersApi.list({ role: 'all', limit: 50 });
      setOrders([...(res.items || [])].sort(byRecent));
    } catch (err) {
      setError(err);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const refreshQuietly = useCallback(async () => {
    const res = await ordersApi.list({ role: 'all', limit: 50 });
    const next = [...(res.items || [])].sort(byRecent);
    setOrders((prev) => (same(prev, next) ? prev : next));
  }, []);
  usePolling(refreshQuietly, { interval: ORDER_LIST_POLL_MS, enabled: orders !== null });
  const onChanged = useCallback(() => { refreshQuietly().catch(() => {}); }, [refreshQuietly]);

  const userId = currentUser?.id;
  return (
    <main className={`main-container threads-page ${orderId ? 'has-thread' : ''}`}>
      <div className="threads-head">
        <h1 className="h1-display">Threads</h1>
        <p className="muted">Talk with your buyers and artists. Each commission is its own conversation.</p>
      </div>
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      {error && orders === null && (
        <div><button type="button" className="btn btn-secondary btn-sm" onClick={load}>Try again</button></div>
      )}

      <div className="threads-layout">
        <nav className="threads-list surface-panel" aria-label="Conversations">
          {orders === null && !error && <p className="caption" role="status">Loading conversations…</p>}
          {orders && orders.length === 0 && (
            <div className="empty-note">
              No conversations yet. They start when you commission an artist, or when someone commissions you.
            </div>
          )}
          {orders && orders.length > 0 && (
            <ul>
              {orders.map((o) => {
                const { party, fallback, relation } = counterpartOf(o, userId);
                const selected = o.id === orderId;
                const name = party?.displayName || fallback;
                return (
                  <li key={o.id}>
                    <a
                      className={`thread-item ${selected ? 'is-current' : ''}`.trim()}
                      href={buildHash('threads', { id: o.id })}
                      aria-current={selected ? 'page' : undefined}
                    >
                      <Avatar name={party?.username || name} size={38} />
                      <span className="thread-item-text">
                        <span className="row-between">
                          <strong className="thread-item-name">{name}</strong>
                          <time className="caption" dateTime={o.updatedAt}>{shortWhen(o.updatedAt)}</time>
                        </span>
                        <span className="caption">{relation} · #{shortId(o.id)}</span>
                        <span className="thread-item-snippet">{o.briefSummary}</span>
                        <span className={`chip ${statusChip(o.status)}`}>{statusLabel(o.status)}</span>
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>

        <section className="thread-pane" aria-label="Selected thread">
          {/* One workspace for every thread: switching swaps its data in place
              instead of re-creating it, so nothing jumps. */}
          {orderId ? (
            <ThreadWorkspace orderId={orderId} currentUser={currentUser} onChanged={onChanged} />
          ) : (
            <div className="thread-empty surface-panel">
              <strong>Pick a conversation</strong>
              <p className="caption">Choose an order on the left to read its notes, see its media and handle payments.</p>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

// ---------------------------------------------------------------------------
// Media: pictures shared in the conversation, grouped like a messaging app
// ---------------------------------------------------------------------------
const MEDIA_TABS = [['watermarked', 'Watermarked'], ['full', 'Full artwork'], ['references', 'References']];

/** Sketches / WIPs (watermarked as posted) and the final preview; the commissioner's reference pictures. */
export function mediaOf(order, updates) {
  const watermarked = [];
  const references = [];
  updates.forEach((u) => {
    const src = safeImageSrc(u.previewAssetUrl || '');
    if (src) watermarked.push({ key: `${u.id}-preview`, anchor: u.id, src, label: UPDATE_TYPES[u.updateType] || 'Post', when: u.createdAt, caption: u.notes });
    (u.referenceImages || []).forEach((ref, i) => {
      const safe = safeImageSrc(ref);
      if (safe) references.push({ key: `${u.id}-ref-${i}`, anchor: u.id, src: safe, label: `Reference ${i + 1}`, when: u.createdAt, caption: u.notes });
    });
  });
  const finalPreview = safeImageSrc(order.deliverable?.watermarkPreviewUrl || '');
  if (finalPreview) {
    watermarked.push({ key: 'final-preview', anchor: 'final', src: finalPreview, label: 'Final piece (watermarked)', when: order.deliverable.createdAt, caption: 'Watermarked preview of the final piece' });
  }
  return { watermarked, references };
}

/** Which tab holds an update's first picture. */
function tabFor(media, anchor) {
  if (media.watermarked.some((m) => m.anchor === anchor)) return 'watermarked';
  if (media.references.some((m) => m.anchor === anchor)) return 'references';
  return null;
}

function MediaGrid({ items, target, empty }) {
  if (items.length === 0) return <div className="empty-note">{empty}</div>;
  return (
    <ul className="media-grid">
      {items.map((m) => (
        <li key={m.key} data-anchor={m.anchor} className={target === m.anchor ? 'is-target' : undefined}>
          <figure>
            <ZoomableImage src={m.src} alt={m.label} title={m.label} caption={m.caption} />
            <figcaption className="caption">{m.label} · {shortWhen(m.when)}</figcaption>
          </figure>
        </li>
      ))}
    </ul>
  );
}

/** The finished, unwatermarked piece: always for its artist, for the commissioner once paid in full. */
function FullArtwork({ order, isArtist, isClient }) {
  const d = order.deliverable;
  if (!d) {
    return <div className="empty-note">The finished piece shows up here once the artist delivers it.</div>;
  }
  const unlockedForClient = isClient && d.unlocked && order.status === 'COMPLETED';
  const link = d.finalAssetUrl ? safeHttpUrl(d.finalAssetUrl) : null;
  if (isArtist || unlockedForClient) {
    if (d.finalFile) return <FinalFileView order={order} file={d.finalFile} caption={isArtist ? 'Your final piece, as uploaded' : undefined} />;
    if (link) {
      return (
        <div className="alert alert-success">
          <a href={link} target="_blank" rel="noopener noreferrer">Open the final file</a>
        </div>
      );
    }
    return <p className="caption">The final file was delivered through a private storage location. See Order details.</p>;
  }
  if (isClient) {
    return (
      <div className="empty-note">
        The full artwork unlocks after you pay the final balance ({formatCents(order.finalAmountCents)}). Until then, the
        watermarked preview is under Watermarked.
      </div>
    );
  }
  return <div className="empty-note">Only the commissioner and the artist can open the final file.</div>;
}

function MediaPanel({ order, media, isArtist, isClient, tab, onTab, target, onClose }) {
  const bodyRef = useRef(null);
  const tabs = MEDIA_TABS.filter(([key]) => key !== 'references' || media.references.length > 0);

  // Bring the picture a message pointed at into view, inside the panel only
  // (never scrolling the page), and focus it so Enter opens the lightbox.
  useEffect(() => {
    if (!target) return;
    const body = bodyRef.current;
    const el = body?.querySelector(`[data-anchor="${target.anchor}"]`);
    if (!el) return;
    body.scrollTop = Math.max(0, el.offsetTop - body.offsetTop - 8);
    el.querySelector('button')?.focus({ preventScroll: true });
  }, [target, tab]);

  return (
    <aside
      id="thread-media"
      className="media-panel"
      aria-label="Media"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="media-panel-head">
        <strong>Media</strong>
        <button type="button" className="drawer-close" aria-label="Close media" onClick={onClose}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
      <div className="media-tabs" role="tablist" aria-label="Media type">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`media-tab-${key}`}
            aria-selected={tab === key}
            aria-controls="media-tabpanel"
            className={`media-tab ${tab === key ? 'is-current' : ''}`.trim()}
            onClick={() => onTab(key)}
          >
            {label}
            {key === 'watermarked' && <span className="media-count">{media.watermarked.length}</span>}
            {key === 'references' && <span className="media-count">{media.references.length}</span>}
          </button>
        ))}
      </div>
      <div className="media-body" id="media-tabpanel" role="tabpanel" aria-labelledby={`media-tab-${tab}`} ref={bodyRef}>
        {tab === 'watermarked' && (
          <MediaGrid
            items={media.watermarked}
            target={target?.anchor}
            empty="No sketches or WIPs yet. What the artist posts shows up here, watermarked."
          />
        )}
        {tab === 'references' && <MediaGrid items={media.references} target={target?.anchor} empty="No reference pictures." />}
        {tab === 'full' && <FullArtwork order={order} isArtist={isArtist} isClient={isClient} />}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Contract bar: payment and sketch status, with the one action that is due
// ---------------------------------------------------------------------------
function ContractBar({ order, isClient, isArtist, hasSketch, busy, onPay, onApprove, onDetails }) {
  let note = statusLabel(order.status);
  let action = null;
  const closed = !OPEN_STATUSES.includes(order.status);
  switch (order.status) {
    case 'PENDING_DEPOSIT':
      if (isClient && hasSketch) {
        note = 'Like the sketch? Paying the deposit accepts it.';
        action = <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={(e) => onPay('deposit', e.currentTarget)}>Pay deposit {formatCents(order.depositAmountCents)}</button>;
      } else if (isClient) note = 'Waiting for the initial sketch. The deposit opens once it is posted.';
      else if (isArtist) note = hasSketch ? 'Sketch posted. Waiting for the deposit.' : 'Post the initial sketch to get started.';
      break;
    case 'SKETCH_REVIEW':
      if (isClient && hasSketch) {
        note = 'Happy with the sketch? Approve it, or send a revision note.';
        action = <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={onApprove}>Approve sketch</button>;
      } else note = isArtist ? 'Waiting for the commissioner to approve the sketch.' : 'The artist is working on the sketch.';
      break;
    case 'IN_PROGRESS':
      if (isArtist && !order.deliverable) {
        note = 'Work in progress. Deliver the final piece when it is done.';
        action = <button type="button" className="btn btn-secondary btn-sm" onClick={onDetails}>Deliver final piece</button>;
      } else note = 'Work in progress.';
      break;
    case 'AWAITING_FINAL_PAYMENT':
      if (isClient) {
        note = 'Your piece is ready! Pay the final balance to unlock the full file.';
        action = <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={(e) => onPay('final', e.currentTarget)}>Pay final balance {formatCents(order.finalAmountCents)}</button>;
      } else note = 'Waiting for the final payment.';
      break;
    default:
      break;
  }
  const paid = (ok) => (ok ? 'chip-success' : 'chip-gold');
  return (
    <div className={`contract-bar ${closed ? 'is-closed' : ''}`.trim()} role="region" aria-label="Contract">
      <dl className="contract-facts">
        <div><dt>Deposit</dt><dd><span className={`chip ${paid(order.depositPaid)}`}>{order.depositPaid ? 'Paid' : 'Not paid'}</span></dd></div>
        <div><dt>Final</dt><dd><span className={`chip ${paid(order.finalPaid)}`}>{order.finalPaid ? 'Paid' : 'Not paid'}</span></dd></div>
        <div><dt>Revisions</dt><dd>{order.revisionsUsed} / {order.maxRevisionsAllowed}</dd></div>
        <div><dt>Total</dt><dd>{formatCents(order.agreedPriceCents)}</dd></div>
      </dl>
      <div className="contract-next">
        <span className="contract-note">{note}</span>
        {action}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The conversation workspace (stays mounted while switching threads)
// ---------------------------------------------------------------------------
function ThreadWorkspace({ orderId, currentUser, onChanged }) {
  const [data, setData] = useState(null); // { orderId, order, updates }
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [mediaOpen, setMediaOpen] = useState(false);
  const [mediaTab, setMediaTab] = useState('watermarked');
  const [mediaTarget, setMediaTarget] = useState(null); // { anchor, n }
  const [checkout, setCheckout] = useState(null); // 'deposit' | 'final'
  const [details, setDetails] = useState({ id: null, open: false });
  const toast = useToast();
  const logRef = useRef(null);
  const mediaButtonRef = useRef(null);
  const detailsButtonRef = useRef(null);
  const payButtonRef = useRef(null);
  const seq = useRef(0);

  const load = useCallback(async (id, { quiet = false } = {}) => {
    const mine = ++seq.current;
    try {
      const [detail, page] = await Promise.all([ordersApi.getById(id), ordersApi.listUpdates(id, { limit: 50 })]);
      if (mine !== seq.current) return; // a newer thread or refresh won
      const next = { orderId: id, order: detail, updates: page.items || [] };
      setData((prev) => (same(prev, next) ? prev : next));
      setError(null);
    } catch (err) {
      if (quiet) throw err; // the poller backs off; the screen keeps its data
      if (mine === seq.current) setError(err);
    }
  }, []);

  // A new thread loads in place: the previous one stays on screen (dimmed) until it arrives.
  useEffect(() => {
    setError(null);
    setMediaTarget(null);
    setCheckout(null);
    load(orderId);
  }, [orderId, load]);

  const reload = useCallback(() => load(orderId), [load, orderId]);
  usePolling(() => load(orderId, { quiet: true }), {
    interval: ORDER_POLL_MS,
    enabled: Boolean(data) && !busy && !checkout && !details.open,
  });

  // Newest message in view: scrolls the message list itself, never the page.
  const shownId = data?.orderId;
  const count = data?.updates.length ?? 0;
  useLayoutEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [shownId, count]);

  // Order details opens on top of the thread; it slides out before unmounting.
  useEffect(() => {
    if (details.open || !details.id) return undefined;
    const timer = setTimeout(() => setDetails({ id: null, open: false }), DRAWER_MS);
    return () => clearTimeout(timer);
  }, [details]);

  const switching = Boolean(data) && data.orderId !== orderId;

  if (!data) {
    return (
      <div className="thread surface-panel thread-loading">
        {error ? (
          <>
            <ErrorBanner error={error} />
            <div><button type="button" className="btn btn-secondary btn-sm" onClick={reload}>Try again</button></div>
          </>
        ) : <p className="caption" role="status">Loading conversation…</p>}
      </div>
    );
  }

  const { order, updates } = data;
  const userId = currentUser?.id;
  const isClient = order.clientId === userId;
  const isArtist = order.artistId === userId;
  const { party, fallback, relation } = counterpartOf(order, userId);
  const active = ACTIVE_STATUSES.includes(order.status);
  const sketchFirst = order.status === 'PENDING_DEPOSIT';
  const hasSketch = updates.some((u) => u.updateType === 'SKETCH');
  const media = mediaOf(order, updates);
  const mediaCount = media.watermarked.length + media.references.length;
  const artistName = order.parties?.artist.displayName;

  let composer = null;
  if (isClient && active) composer = <FeedbackBox key={order.id} order={order} busy={busy || switching} onSend={send} />;
  else if (isArtist && (active || sketchFirst)) composer = <ArtistUpdateBox key={order.id} order={order} busy={busy || switching} onSend={send} />;

  async function send(payload) {
    setBusy(true);
    try {
      await ordersApi.createUpdate(order.id, payload);
      await load(order.id);
      onChanged?.();
      toast.success(payload.updateType === 'REVISION_NOTE' ? 'Your note was sent to the artist.' : 'Your update was posted.');
      return true;
    } catch (err) {
      toast.error(err);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    setBusy(true);
    try {
      await ordersApi.transition(order.id, { action: 'APPROVE_SKETCH' });
      await load(order.id);
      onChanged?.();
      toast.success('Sketch approved. The artist can start on the full piece.');
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }

  async function onPaid(milestone, amount) {
    setCheckout(null);
    await load(order.id);
    onChanged?.();
    toast.show({
      variant: 'success',
      celebrate: true,
      title: milestone === 'deposit' ? 'Deposit received, thank you!' : 'All paid up!',
      message: milestone === 'deposit'
        ? `Your ${formatCents(amount)} deposit went through. ${artistName || 'The artist'} can start on the full piece now.`
        : `Your ${formatCents(amount)} final payment went through. The full artwork is under Media › Full artwork.`,
    });
  }

  function openMedia(anchor) {
    const tab = anchor ? tabFor(media, anchor) : null;
    if (tab) setMediaTab(tab);
    setMediaTarget(anchor ? { anchor, n: Date.now() } : null);
    setMediaOpen(true);
  }
  function closeMedia() {
    setMediaOpen(false);
    setMediaTarget(null);
    mediaButtonRef.current?.focus();
  }
  const openDetails = () => setDetails({ id: order.id, open: true });

  let revision = 0;
  return (
    <>
      <article
        className={`thread surface-panel ${switching ? 'is-switching' : ''} ${mediaOpen ? 'media-open' : ''}`.trim()}
        aria-labelledby="thread-title"
        aria-busy={switching || undefined}
      >
        <header className="thread-head">
          <Avatar name={party?.username || fallback} size={44} />
          <div className="stack tight thread-head-text">
            <h2 id="thread-title" className="h3-subheading">
              <PartyName party={party} fallback={fallback} currentUserId={userId} />
            </h2>
            <span className="caption">
              {relation} · Order #{shortId(order.id)} · <span className={`chip ${statusChip(order.status)}`}>{statusLabel(order.status)}</span>
            </span>
          </div>
          <div className="row thread-head-actions">
            <a className="btn btn-tertiary btn-sm thread-back" href={buildHash('threads')}>All threads</a>
            <button
              ref={mediaButtonRef}
              type="button"
              className={`btn btn-sm media-toggle ${mediaOpen ? 'btn-secondary is-current' : 'btn-tertiary'}`}
              aria-expanded={mediaOpen}
              aria-controls="thread-media"
              onClick={() => (mediaOpen ? closeMedia() : openMedia(null))}
            >
              Media <span className="media-count">{mediaCount}</span>
            </button>
            <button ref={detailsButtonRef} type="button" className="btn btn-secondary btn-sm" onClick={openDetails}>
              Order details
            </button>
          </div>
        </header>

        <ContractBar
          order={order}
          isClient={isClient}
          isArtist={isArtist}
          hasSketch={hasSketch}
          busy={busy || switching}
          onPay={(milestone, button) => {
            payButtonRef.current = button;
            setCheckout(milestone);
          }}
          onApprove={approve}
          onDetails={openDetails}
        />

        <div className={`thread-body ${composer ? 'with-composer' : ''}`.trim()}>
          <section className="thread-chat" aria-labelledby="thread-chat-title">
            <h3 id="thread-chat-title" className="thread-section-title">Conversation</h3>
            <ol className="chat-log" ref={logRef} aria-label="Messages">
              <li className={`chat-msg ${isClient ? 'mine' : 'theirs'} chat-brief`}>
                <span className="chat-meta">
                  {isClient ? 'You' : <PartyName party={order.parties?.client} fallback="The commissioner" currentUserId={userId} />} · The brief · <time dateTime={order.createdAt}>{formatWhen(order.createdAt)}</time>
                </span>
                <p>{order.briefSummary}</p>
              </li>
              {updates.map((u) => {
                const isNote = u.updateType === 'REVISION_NOTE';
                if (isNote) revision += 1;
                const mine = u.authorId === userId;
                const pictures = (u.previewAssetUrl ? 1 : 0) + (u.referenceImages?.length || 0);
                const who = mine ? 'You'
                  : u.authorId === order.artistId
                    ? <PartyName party={order.parties?.artist} fallback={artistName || 'The artist'} currentUserId={userId} />
                    : <PartyName party={order.parties?.client} fallback="The commissioner" currentUserId={userId} />;
                return (
                  <li key={u.id} className={`chat-msg ${mine ? 'mine' : 'theirs'} ${isNote ? 'chat-note' : 'chat-post'}`}>
                    <span className="chat-meta">
                      {who} · {isNote ? `Revision note ${revision} of ${order.maxRevisionsAllowed}` : UPDATE_TYPES[u.updateType] || u.updateType}
                      {' · '}<time dateTime={u.createdAt}>{formatWhen(u.createdAt)}</time>
                    </span>
                    <p>{u.notes}</p>
                    {pictures > 0 && (
                      <button type="button" className="link-button chat-art-link" onClick={() => openMedia(u.id)}>
                        {pictures === 1 ? 'See the picture in Artwork' : `See the ${pictures} pictures in Artwork`}
                      </button>
                    )}
                  </li>
                );
              })}
              {updates.length === 0 && (
                <li className="chat-empty caption">
                  No notes yet. {isArtist ? 'Post a sketch or WIP to start.' : 'The artist’s first sketch shows up here.'}
                </li>
              )}
            </ol>
            {!composer && (
              <p className="caption thread-closed">
                {isClient && sketchFirst
                  ? 'Notes open once the deposit is paid. Pay it above after you have seen the sketch.'
                  : `New notes are closed while the order is “${statusLabel(order.status).toLowerCase()}”.`}
              </p>
            )}
          </section>

          {composer && (
            <aside className="thread-composer" aria-label={isClient ? 'Send a revision note' : 'Post an update'}>
              {composer}
            </aside>
          )}
        </div>

        {mediaOpen && (
          <MediaPanel
            order={order}
            media={media}
            isArtist={isArtist}
            isClient={isClient}
            tab={mediaTab}
            onTab={(t) => { setMediaTab(t); setMediaTarget(null); }}
            target={mediaTarget}
            onClose={closeMedia}
          />
        )}
      </article>

      {checkout && (
        <CheckoutDialog
          order={order}
          milestone={checkout}
          artistName={artistName}
          returnFocusTo={payButtonRef.current}
          onClose={() => setCheckout(null)}
          onPaid={onPaid}
        />
      )}

      {details.id && (
        <OrderDrawer
          open={details.open}
          onRequestClose={() => setDetails((d) => ({ ...d, open: false }))}
          returnFocusTo={detailsButtonRef.current}
        >
          <OrderWorkspace
            key={details.id}
            orderId={details.id}
            currentUser={currentUser}
            inThreads
            onChanged={async () => { await reload(); onChanged?.(); }}
            onActivity={reload}
            onClose={() => setDetails((d) => ({ ...d, open: false }))}
          />
        </OrderDrawer>
      )}
    </>
  );
}
