import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { adminApi, formatCents, ordersApi } from '../api/client';
import {
  DISPUTE_REASONS, DISPUTE_STATUS, REFUND_DESTINATION, formatWhen, refundLines, refundTotal,
} from '../lib/orders';
import { buildHash } from '../lib/router';
import { clearLimit, flagLimit } from '../lib/limitFeedback';
import { countNonSpace, fitNonSpace } from '../lib/limits';
import CharCount from './CharCount';
import ErrorBanner from './ErrorBanner';
import { useToast } from './Toast';

const NOTES_MIN = 10;
const NOTES_MAX = 5000;
const shortId = (id) => String(id).slice(0, 8);

/** How the queue is laid out; the choice is remembered in this browser. */
export const LAYOUTS = [
  { id: 'list', label: 'Column', cols: 1 },
  { id: 'grid-2', label: '2-column grid', cols: 2 },
  { id: 'grid-3', label: '3-column grid', cols: 3 },
];
const LAYOUT_KEY = 'crabink:court-layout';
function loadLayout() {
  try {
    const saved = window.localStorage.getItem(LAYOUT_KEY);
    return LAYOUTS.some((l) => l.id === saved) ? saved : 'list';
  } catch {
    return 'list';
  }
}

/** A one-line taste of the complaint for the compact card. */
export function previewText(text, max = 140) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

const STATUS_PILL = { OPEN: 'court-pill-open', UNDER_REVIEW: 'court-pill-review' };
const STATUS_SHORT = { OPEN: 'Open', UNDER_REVIEW: 'Under review' };

const FILTERS = [
  ['', 'All active'],
  ['OPEN', 'Open'],
  ['UNDER_REVIEW', 'Under review'],
];

/**
 * The outcomes an admin can pick, with what each one does to money and to the
 * order, worded from the queue item (the refund amounts come from the API).
 */
function outcomesFor(item) {
  const resumes = item.order.hasDeliverable
    ? 'The order resumes, waiting for the final payment.'
    : 'The order resumes where the work left off.';
  const refund = (lines, total) => (lines.length
    ? `${lines.join('; ')}. ${formatCents(total)} is taken back from the artist’s balance. The order is cancelled.`
    : 'Nothing was paid through CrabInk, so no money moves. The order is cancelled.');
  const list = [];
  if (item.dispute.resolutionStatus === 'OPEN') {
    list.push({ value: 'UNDER_REVIEW', label: 'Mark as under review', effect: 'Both parties see that the Crab Court is looking into it. Nothing else changes.' });
  }
  list.push(
    { value: 'RESOLVED_RELEASE_TO_ARTIST', label: 'Side with the artist', effect: `No money moves. ${resumes}` },
    { value: 'RESOLVED_REFUND', label: 'Refund the buyer in full', effect: refund(refundLines(item.refundPreview.full), refundTotal(item.refundPreview.full)) },
    { value: 'RESOLVED_PARTIAL_REFUND', label: 'Split: refund half', effect: refund(refundLines(item.refundPreview.partial), refundTotal(item.refundPreview.partial)) },
    { value: 'DISMISSED', label: 'Dismiss', effect: `No money moves. ${resumes}` },
  );
  return list;
}

/** The toast after a resolution: says exactly where any refund went. */
function resolvedMessage(outcome, refunds) {
  if (outcome === 'UNDER_REVIEW') return { title: 'Marked as under review', message: 'Both parties can see the Crab Court is on it.' };
  if (refunds.length === 0) {
    return {
      title: 'Dispute resolved',
      message: outcome.includes('REFUND') ? 'No money had been paid through CrabInk, so nothing was refunded.' : 'No money moved.',
    };
  }
  const destinations = [...new Set(refunds.map((r) => REFUND_DESTINATION[r.destination]?.short))].join(' and ');
  return { title: `${destinations}: ${formatCents(refundTotal(refunds))}`, message: `${refundLines(refunds).join('; ')}.` };
}

function LayoutIcon({ cols }) {
  const w = cols === 1 ? 14 : cols === 2 ? 6 : 3.4;
  const gap = cols === 1 ? 0 : cols === 2 ? 2 : 1.9;
  return (
    <svg viewBox="0 0 18 18" width="16" height="16" aria-hidden="true" focusable="false">
      {Array.from({ length: cols }, (_, i) => (
        <rect key={i} x={2 + i * (w + gap)} y="2" width={w} height="14" rx="1.6" fill="currentColor" />
      ))}
    </svg>
  );
}

/** "Notes for both parties": at most this many characters, not counting spaces. */
export const NOTES_LIMIT = 2500;

const MODAL_FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The full dispute in a pop-up: closes with ×, Close, the backdrop or Escape,
 * keeps focus inside while open and returns it to the card's button after.
 */
function DisputeModal({ titleId, onClose, children }) {
  const panelRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const opener = document.activeElement;
    const { overflow } = document.body.style;
    document.body.style.overflow = 'hidden';
    panelRef.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, []);

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeRef.current();
      return;
    }
    if (e.key !== 'Tab') return;
    const items = [...panelRef.current.querySelectorAll(MODAL_FOCUSABLE)];
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div className="court-modal-root">
      <div className="court-modal-backdrop" aria-hidden="true" onMouseDown={() => closeRef.current()} />
      <div
        ref={panelRef}
        className="court-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <button type="button" className="court-modal-x" aria-label="Close dispute review" onClick={() => closeRef.current()}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function DisputeCard({ item, onResolved }) {
  const { dispute, order, parties, payments } = item;
  const outcomes = outcomesFor(item);
  // The draft lives here, so closing the pop-up and opening it again keeps it.
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const toast = useToast();
  const uid = useId();
  const titleId = `${uid}-title`;
  const modalTitleId = `${uid}-modal-title`;
  const notesId = `${uid}-notes`;
  const countId = `${uid}-notes-count`;
  const chosen = outcomes.find((o) => o.value === outcome);
  const needsNotes = outcome !== '' && outcome !== 'UNDER_REVIEW';
  const trimmed = notes.trim();
  const notesCount = countNonSpace(notes);
  const notesProblem = needsNotes && trimmed.length < NOTES_MIN ? `Write at least ${NOTES_MIN} characters explaining the decision.` : null;
  const openedBy = dispute.openedByUserId === parties.client.id ? `${parties.client.displayName} (commissioner)` : `${parties.artist.displayName} (artist)`;
  const status = DISPUTE_STATUS[dispute.resolutionStatus] || { label: dispute.resolutionStatus };
  const reason = DISPUTE_REASONS[dispute.reasonCode] || dispute.reasonCode;
  const title = `${order.pieceTitle} · Order #${shortId(order.id)}`;
  const pill = (
    <span className={`court-pill ${STATUS_PILL[dispute.resolutionStatus] || ''}`.trim()} title={status.label}>
      {STATUS_SHORT[dispute.resolutionStatus] || status.label}
    </span>
  );
  const facts = (
    <dl className="court-facts">
      <div className="court-fact-wide"><dt>Reason</dt><dd>{reason}</dd></div>
      <div><dt>Commissioner</dt><dd>{parties.client.displayName} <span className="caption">@{parties.client.username}</span></dd></div>
      <div><dt>Artist</dt><dd><a className="party-link" href={buildHash('artist', { id: parties.artist.id })}>{parties.artist.displayName}</a> <span className="caption">@{parties.artist.username}</span></dd></div>
      <div><dt>Price</dt><dd>{formatCents(order.agreedPriceCents)}</dd></div>
    </dl>
  );

  function onNotesChange(e) {
    const el = e.target;
    const { value, clamped } = fitNonSpace(notes, el.value, NOTES_LIMIT);
    setNotes(value);
    if (clamped) flagLimit(el);
    else if (countNonSpace(value) < NOTES_LIMIT) clearLimit(notesId);
  }

  async function submit(event) {
    event.preventDefault();
    if (!chosen || notesProblem || busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = { resolutionStatus: outcome };
      if (trimmed) body.resolutionNotes = trimmed;
      const result = await ordersApi.resolveDispute(order.id, body);
      const { title: toastTitle, message } = resolvedMessage(outcome, result.refunds || []);
      toast.show({ variant: 'success', title: toastTitle, message });
      setOpen(false);
      onResolved();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  // Clicking the card opens the review, except on its own links and buttons.
  const onCardClick = (e) => {
    if (e.target.closest('a, button')) return;
    setOpen(true);
  };

  return (
    <article className="court-card" aria-labelledby={titleId}>
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- the Review button below is the keyboard way in */}
      <div className="court-summary" onClick={onCardClick}>
        <header className="court-card-head">
          <div className="stack tight">
            <h2 id={titleId} className="h3-subheading">{title}</h2>
            <span className="caption">Opened by {openedBy} · {formatWhen(dispute.createdAt)}</span>
          </div>
          {pill}
        </header>
        {facts}
        <p className="court-preview">{previewText(dispute.details)}</p>
        <button type="button" className="btn btn-secondary btn-sm court-toggle" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          Review dispute
        </button>
      </div>

      {open && (
        <DisputeModal titleId={modalTitleId} onClose={() => setOpen(false)}>
          <header className="court-modal-head">
            <div className="stack tight">
              <h2 id={modalTitleId} className="h2-heading">{title}</h2>
              <span className="caption">Opened by {openedBy} · {formatWhen(dispute.createdAt)}</span>
            </div>
            {pill}
          </header>

          <div className="court-modal-body">
            {facts}
            <blockquote className="dispute-details">{dispute.details}</blockquote>

            <section className="dispute-payments" aria-label="Payments">
              <h3 className="thread-section-title">Paid so far</h3>
              {payments.length === 0 ? (
                <p className="caption">Nothing was paid through CrabInk for this order.</p>
              ) : (
                <ul>
                  {payments.map((p) => (
                    <li key={p.stage}>
                      <strong>{p.stage === 'DEPOSIT' ? 'Deposit' : 'Final payment'}</strong> {formatCents(p.amountCents)}
                      {' · '}{p.method === 'CARD' ? 'paid by card' : 'paid from CrabInk balance'}
                      <span className="caption"> · {formatWhen(p.paidAt)}</span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="row">
                <a className="link-button" href={buildHash('threads', { id: order.id })}>Open the order thread</a>
                <a className="link-button" href={buildHash('orders', { id: order.id })}>Open the order and its posts</a>
              </div>
            </section>

            <form className="dispute-resolve" onSubmit={submit} aria-label={`Resolve dispute on order ${shortId(order.id)}`}>
              <fieldset disabled={busy}>
                <legend className="thread-section-title">Decision</legend>
                <div className="dispute-outcomes">
                  {outcomes.map((o) => (
                    <label key={o.value} className={`dispute-outcome ${outcome === o.value ? 'is-current' : ''}`.trim()}>
                      <input type="radio" name={`${uid}-outcome`} value={o.value} checked={outcome === o.value} onChange={() => setOutcome(o.value)} />
                      <span className="stack tight">
                        <strong>{o.label}</strong>
                        <span className="caption">{o.effect}</span>
                      </span>
                    </label>
                  ))}
                </div>
                <label className="field-label" htmlFor={notesId}>
                  Notes for both parties {needsNotes ? '(required)' : '(optional)'}
                </label>
                <textarea
                  id={notesId}
                  className="input court-notes"
                  rows={5}
                  maxLength={NOTES_MAX}
                  value={notes}
                  onChange={onNotesChange}
                  aria-describedby={countId}
                  aria-invalid={Boolean(notes && notesProblem) || undefined}
                />
                <div className="field-foot">
                  <span className="caption">
                    {notes && notesProblem
                      ? <span className="field-error">{notesProblem}</span>
                      : 'Spaces and line breaks don’t count toward the limit.'}
                  </span>
                  <CharCount id={countId} fieldId={notesId} count={notesCount} max={NOTES_LIMIT} />
                </div>
                <ErrorBanner error={error} onDismiss={() => setError(null)} />
                <div className="row">
                  <button type="submit" className="btn btn-primary btn-sm" disabled={!chosen || Boolean(notesProblem)}>
                    {busy ? 'Saving…' : outcome === 'UNDER_REVIEW' ? 'Mark under review' : 'Resolve dispute'}
                  </button>
                </div>
              </fieldset>
            </form>
          </div>

          <footer className="court-modal-foot">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(false)}>Close</button>
          </footer>
        </DisputeModal>
      )}
    </article>
  );
}

/**
 * The Crab Court: active disputes (oldest first) for ADMIN accounts, each with
 * how it was paid and what every outcome would do to the money. The API is the
 * gate (403 for anyone else); this page only explains that to non-admins.
 */
export default function DisputesView({ currentUser }) {
  const [filter, setFilter] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [layout, setLayout] = useState(loadLayout);
  const isAdmin = currentUser?.role === 'ADMIN';

  function chooseLayout(id) {
    setLayout(id);
    try {
      window.localStorage.setItem(LAYOUT_KEY, id);
    } catch {
      // Not stored: the choice lasts for this visit.
    }
  }

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await adminApi.listDisputes({ status: filter || undefined, limit: 50 }));
    } catch (err) {
      setError(err);
    }
  }, [filter]);

  useEffect(() => {
    if (isAdmin) load();
  }, [isAdmin, load]);

  if (!isAdmin) {
    return (
      <main className="main-container">
        <h1 className="h1-display">Disputes</h1>
        <div className="empty-note">Only Crab Court admins can review disputes. If you have a problem with an order, open it and choose “Need help?”.</div>
      </main>
    );
  }

  return (
    <main className={`main-container disputes-page is-${layout}`}>
      <div>
        <h1 className="h1-display">Disputes</h1>
        <p className="muted">The Crab Court’s queue: every open dispute, oldest first. Refunds go back the way each payment was made.</p>
      </div>
      <div className="court-toolbar">
        <div className="row" role="group" aria-label="Filter disputes">
          {FILTERS.map(([value, label]) => (
            <button
              key={value || 'all'}
              type="button"
              className={`btn btn-sm ${filter === value ? 'btn-secondary' : 'btn-tertiary'}`}
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="court-layouts" role="group" aria-label="Layout">
          {LAYOUTS.map((l) => (
            <button
              key={l.id}
              type="button"
              className="court-layout-btn"
              aria-pressed={layout === l.id}
              aria-label={l.label}
              title={l.label}
              onClick={() => chooseLayout(l.id)}
            >
              <LayoutIcon cols={l.cols} />
            </button>
          ))}
        </div>
      </div>
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      {data === null && !error && <p className="caption" role="status">Loading disputes…</p>}
      {data && data.items.length === 0 && <div className="empty-note">No disputes waiting. The Crab Court is all caught up.</div>}
      {data && data.items.length > 0 && (
        <div className={`court-queue court-${layout}`}>
          {data.items.map((item) => (
            <DisputeCard
              key={`${item.dispute.id}-${item.dispute.resolutionStatus}`}
              item={item}
              onResolved={load}
            />
          ))}
        </div>
      )}
    </main>
  );
}
