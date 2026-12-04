import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatCents, ordersApi } from '../api/client';
import { getArtist } from '../lib/marketplace';
import { buildHash, navigate } from '../lib/router';
import {
  ACTIVE_STATUSES,
  DISPUTABLE_STATUSES,
  DISPUTE_REASONS,
  DISPUTE_STATUS,
  ORDER_STATUS,
  UPDATE_TYPES,
  formatWhen,
  statusChip,
  statusLabel,
} from '../lib/orders';
import {
  IMAGE_ACCEPT,
  MAX_REFERENCE_IMAGES,
  fileToFinalPiece,
  fileToReferenceImage,
  fileToSketchPreview,
} from '../lib/images';
import { safeHttpUrl, safeImageSrc } from '../lib/url';
import { ORDER_LIST_POLL_MS, ORDER_POLL_MS, usePolling } from '../lib/usePolling';
import { ZoomableImage } from './Lightbox';
import { useArtistDetails } from './Cards';
import CheckoutDialog from './CheckoutDialog';
import { LIMITS, clampText } from '../lib/limits';
import CharCount from './CharCount';
import ErrorBanner from './ErrorBanner';
import LimitNote from './LimitNote';
import { useToast } from './Toast';

const shortId = (id) => String(id).slice(0, 8);

// ---------------------------------------------------------------------------
// Background refresh helpers
// ---------------------------------------------------------------------------
const sameData = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Keeps the old value (no re-render) when a refresh brings the same data. */
const keepIfSame = (next) => (prev) => (sameData(prev, next) ? prev : next);

/** What a cheap GET /api/orders/{id} tells us changed since the last full load. */
const orderSummary = (o) => (o
  ? [o.status, o.updatedAt, o.updatesCount, o.hasActiveDispute, o.depositPaid, o.finalPaid,
    o.sketchApproved, o.revisionsUsed, Boolean(o.deliverable), o.deliverable?.unlocked].join('|')
  : '');
/** Every Nth quiet tick reloads everything anyway (e.g. a dispute moving to "under review"). */
const FULL_REFRESH_EVERY = 6;

const DRAFT_SKIP_TYPES = new Set(['checkbox', 'radio', 'file', 'hidden', 'button', 'submit', 'reset']);
/** Unsent text, picked pictures or a prepared sketch anywhere inside `root`. */
function hasDraft(root) {
  const typed = [...root.querySelectorAll('textarea, input')].some((el) => !el.disabled && !el.readOnly
    && !DRAFT_SKIP_TYPES.has(el.type) && el.value.trim() !== '');
  return typed || Boolean(root.querySelector('[aria-label="Chosen reference pictures"], .sketch-upload'));
}

function PinIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 3h6l-1 6 4 4H6l4-4ZM12 13v8" />
    </svg>
  );
}

/**
 * A preview image (sketch, WIP or watermarked final) that opens in the full-view
 * lightbox exactly as posted, watermark included. Unsafe sources are not shown.
 */
function PreviewLink({ url, label, caption }) {
  const src = safeImageSrc(url || '');
  if (!src) return null;
  return (
    <figure className="update-preview">
      <ZoomableImage src={src} alt={label} title={label} caption={caption} />
      <figcaption className="caption">Click to view full size</figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------------------
// People on the order
// ---------------------------------------------------------------------------
/**
 * One side of an order by name. Links to their artist page when they have one,
 * so buyers can commission the same artist again without searching. Shows "You"
 * for the signed-in user.
 */
export function PartyName({ party, fallback, currentUserId }) {
  if (party && party.id === currentUserId) return <span className="party-name party-you">You</span>;
  const name = party?.displayName || fallback;
  if (party?.hasArtistProfile) {
    return (
      <a className="party-name party-link" href={buildHash('artist', { id: party.id })} title={`See ${name}’s artist page`}>
        {name}
      </a>
    );
  }
  return <span className="party-name">{name}</span>;
}

/** "Artist: X · Commissioner: Y", each name linking to their artist page when there is one. */
export function OrderPeople({ order, currentUserId, artistName, className = 'order-people caption' }) {
  return (
    <p className={className}>
      <span>Artist: <PartyName party={order.parties?.artist} fallback={artistName || 'the artist'} currentUserId={currentUserId} /></span>
      <span aria-hidden="true"> · </span>
      <span>Commissioner: <PartyName party={order.parties?.client} fallback="the commissioner" currentUserId={currentUserId} /></span>
    </p>
  );
}

// ---------------------------------------------------------------------------
// The brief
// ---------------------------------------------------------------------------
function PaidChip({ paid, at }) {
  return paid
    ? <span className="chip chip-success" title={at ? `Paid ${formatWhen(at)}` : undefined}>Paid</span>
    : <span className="chip chip-gold">Not paid yet</span>;
}

function BriefCard({ order, artistName, tierTitle }) {
  const started = order.depositPaid;
  const overdue = ACTIVE_STATUSES.includes(order.status)
    && order.nextUpdateDueAt && new Date(order.nextUpdateDueAt) < new Date();
  const max = order.maxRevisionsAllowed;
  return (
    <section className="brief-card" aria-labelledby="brief-title" id="order-summary">
      <span className="pin-label"><PinIcon /> The brief</span>
      <div>
        <h3 id="brief-title" className="h3-subheading">{tierTitle || 'Commission'}</h3>
        {artistName && (
          <span className="caption">
            by <a className="party-link" href={buildHash('artist', { id: order.artistId })}>{artistName}</a>
          </span>
        )}
      </div>
      <p className="brief-text">{order.briefSummary}</p>

      <dl className="brief-facts">
        <div className="brief-total"><dt>Total</dt><dd>{formatCents(order.agreedPriceCents)}</dd></div>
        <div>
          <dt>Deposit (50%)</dt>
          <dd>{formatCents(order.depositAmountCents)} <PaidChip paid={order.depositPaid} at={order.depositPaidAt} /></dd>
        </div>
        <div>
          <dt>Final balance (50%)</dt>
          <dd>{formatCents(order.finalAmountCents)} <PaidChip paid={order.finalPaid} at={order.finalPaidAt} /></dd>
        </div>
        <div>
          <dt>Next update due</dt>
          <dd>
            {started
              ? formatWhen(order.nextUpdateDueAt, order.status === 'DISPUTED' ? 'Paused during the dispute' : 'No update due right now')
              : 'Starts after the deposit'}
            {overdue && <span className="chip chip-error">Overdue</span>}
          </dd>
        </div>
        <div>
          <dt>Target completion</dt>
          <dd>{started ? formatWhen(order.targetCompletionAt) : `About ${order.estimatedTurnaroundDays} days after the deposit`}</dd>
        </div>
        <div>
          <dt>Revisions</dt>
          <dd>
            {max === 0 ? 'Not included in this tier' : `${order.revisionsUsed} / ${max} revisions used`}
            {max > 0 && (
              <span className="revision-meter" aria-hidden="true">
                <span style={{ width: `${Math.min(100, (order.revisionsUsed / max) * 100)}%` }} />
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>Sketch</dt>
          <dd>{order.sketchApproved ? 'Approved' : order.status === 'PENDING_DEPOSIT' ? 'Accepted when the deposit is paid' : 'Not approved yet'}</dd>
        </div>
      </dl>
    </section>
  );
}

// ---------------------------------------------------------------------------
// What happens next
// ---------------------------------------------------------------------------
function NextStep({ order, isClient, isArtist, hasSketch, artistName, busy, onPay, onApprove, payFinalRef }) {
  const who = artistName || 'the artist';
  let tone = 'info';
  let title;
  let text;
  let action = null;

  switch (order.status) {
    case 'PENDING_DEPOSIT':
      // Sketch first: the deposit opens once the artist has posted the initial sketch.
      if (isClient && hasSketch) {
        title = 'Like the sketch?';
        text = `Paying the 50% deposit accepts the sketch, and ${who} starts on the full piece. Not what you hoped for? You can cancel instead, since nothing has been paid.`;
        action = <button type="button" className="btn btn-primary" disabled={busy} onClick={(e) => onPay('deposit', e.currentTarget)}>Pay Deposit (50%)</button>;
      } else if (isClient) {
        title = 'Waiting for the initial sketch';
        text = `${artistName || 'The artist'} posts a watermarked sketch first. The deposit opens once you can see it below.`;
        action = (
          <button type="button" className="btn btn-primary" disabled aria-describedby="deposit-locked-note">
            Pay Deposit (50%)
          </button>
        );
      } else if (isArtist && hasSketch) {
        title = 'Waiting for the deposit';
        text = 'Your sketch is posted. The commissioner can pay the deposit now.';
      } else if (isArtist) {
        title = 'Post the initial sketch';
        text = 'The commissioner pays the deposit after seeing it. Upload it below: CrabInk adds a watermark and lowers the resolution.';
      } else {
        title = 'Waiting for the sketch and deposit';
        text = hasSketch ? 'The commissioner has not paid the deposit yet.' : 'The artist has not posted the initial sketch yet.';
      }
      break;
    case 'SKETCH_REVIEW':
      if (isClient && hasSketch) {
        title = 'Happy with the sketch?';
        text = `Approving it lets ${who} start on the full piece. Want changes first? Send a revision note below.`;
        action = <button type="button" className="btn btn-primary" disabled={busy} onClick={onApprove}>Approve sketch</button>;
      } else if (isClient) {
        title = 'Waiting for the first sketch';
        text = `${artistName || 'The artist'} is working on it. You will see it in the progress board below.`;
      } else {
        title = 'Sketch stage';
        text = isArtist
          ? (hasSketch ? 'Your sketch is waiting for the commissioner’s approval.' : 'Post your first sketch below so the commissioner can review it.')
          : 'The order is in the sketch stage.';
      }
      break;
    case 'IN_PROGRESS':
      title = 'Work in progress';
      text = isArtist
        ? 'Keep the commissioner in the loop with WIP updates. When the piece is done, submit the final file below.'
        : 'The sketch is approved and the full piece is underway.';
      break;
    case 'AWAITING_FINAL_PAYMENT':
      if (isClient) {
        tone = 'success';
        title = 'Your piece is ready!';
        text = 'Pay the final balance to unlock the full, unwatermarked file.';
        action = <button ref={payFinalRef} type="button" className="btn btn-primary" disabled={busy} onClick={(e) => onPay('final', e.currentTarget)}>Pay Final Balance</button>;
      } else {
        title = 'Waiting for the final payment';
        text = 'The finished file unlocks for the commissioner once they pay the final balance.';
      }
      break;
    case 'COMPLETED':
      tone = 'success';
      title = 'All done';
      text = 'This commission is complete and the final file is unlocked.';
      break;
    case 'DISPUTED':
      tone = 'warning';
      title = 'The Crab Court is reviewing the dispute';
      text = 'The order is paused for both of you. It picks up again once the Crab Court has made a decision.';
      break;
    case 'CANCELLED':
      tone = 'warning';
      title = 'This order was cancelled';
      text = 'Nothing else needs to happen here.';
      break;
    default:
      return null;
  }

  return (
    <div className={`next-step next-step-${tone}`}>
      <div>
        <strong>{title}</strong>
        <p id={order.status === 'PENDING_DEPOSIT' && isClient && !hasSketch ? 'deposit-locked-note' : undefined}>{text}</p>
      </div>
      {action}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Notes & progress board
// ---------------------------------------------------------------------------
function Timeline({ updates, order, currentUserId, start = 0 }) {
  let revision = 0;
  const author = (u) => {
    if (u.authorId === currentUserId) return 'You';
    if (u.authorId === order.artistId) return 'The artist';
    if (u.authorId === order.clientId) return 'The commissioner';
    return 'Someone';
  };
  return (
    <ol className="timeline">
      {updates.map((u, i) => {
        const isNote = u.updateType === 'REVISION_NOTE';
        if (isNote) revision += 1;
        if (i < start) return null; // collapsed: counted, not shown
        return (
          <li key={u.id} className={`milestone ${isNote ? 'milestone-note' : 'milestone-art'}`}>
            <div className="milestone-head">
              <span className={`chip ${isNote ? 'chip-peach' : 'chip-violet'}`}>
                {isNote ? `Revision note ${revision} of ${order.maxRevisionsAllowed}` : UPDATE_TYPES[u.updateType] || u.updateType}
              </span>
              <span className="caption">
                {author(u)} · <time dateTime={u.createdAt}>{formatWhen(u.createdAt)}</time>
              </span>
            </div>
            <p className="milestone-notes">{u.notes}</p>
            <PreviewLink url={u.previewAssetUrl} label={`${UPDATE_TYPES[u.updateType] || 'Update'} preview`} caption={u.notes} />
            {u.referenceImages?.length > 0 && (
              <ul className="reference-thumbs" aria-label="Reference pictures">
                {u.referenceImages.map((src, i) => {
                  const safe = safeImageSrc(src);
                  if (!safe) return null;
                  const label = `Reference picture ${i + 1} of ${u.referenceImages.length}`;
                  return (
                    // Pictures can repeat and their order is fixed, so the position is the key.
                    <li key={i}>
                      <ZoomableImage src={safe} alt={label} title={label} caption={u.notes} />
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function ImageLinkField({ id, value, onChange, label, optional = true }) {
  const bad = value.trim() !== '' && !safeHttpUrl(value);
  return (
    <div className="field">
      <label htmlFor={id}>{label}{optional && <> <span className="caption">(optional)</span></>}</label>
      <input
        id={id}
        className="input"
        type="url"
        maxLength={2048}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="https://"
        aria-invalid={bad ? 'true' : undefined}
      />
      <LimitNote htmlFor={id} />
      {bad && <span className="field-error">Use a web address that starts with https://</span>}
    </div>
  );
}

/**
 * Up to MAX_REFERENCE_IMAGES pictures for a revision note: files from this device
 * (shrunk in the browser) or https:// addresses, with thumbnails and remove buttons.
 */
function ReferencePicker({ images, onChange, disabled }) {
  const [link, setLink] = useState('');
  const [preparing, setPreparing] = useState(false);
  const [problem, setProblem] = useState('');
  const room = MAX_REFERENCE_IMAGES - images.length;
  const full = room <= 0;
  const badLink = link.trim() !== '' && !/^https:\/\//i.test(link.trim());

  async function onFiles(e) {
    const files = [...e.target.files];
    e.target.value = ''; // choosing the same file again still triggers a change
    if (files.length === 0) return;
    const take = files.slice(0, Math.max(0, room));
    setPreparing(true);
    const added = [];
    const issues = [];
    for (const file of take) {
      try {
        added.push({ src: await fileToReferenceImage(file), name: file.name });
      } catch (err) {
        issues.push(`${file.name}: ${err.message}`);
      }
    }
    if (files.length > take.length) {
      issues.push(`Only ${MAX_REFERENCE_IMAGES} pictures fit in one note, so ${files.length - take.length} ${files.length - take.length === 1 ? 'was' : 'were'} left out.`);
    }
    setPreparing(false);
    setProblem(issues.join(' '));
    if (added.length) onChange([...images, ...added]);
  }

  function addLink() {
    const value = link.trim();
    if (full || !value) return;
    const safe = safeHttpUrl(value);
    if (!safe || !safe.startsWith('https://')) {
      setProblem('Use a web address that starts with https://');
      return;
    }
    onChange([...images, { src: safe, name: safe }]);
    setLink('');
    setProblem('');
  }

  return (
    <fieldset className="reference-picker" disabled={disabled}>
      <legend>
        Reference pictures <span className="caption">(optional, up to {MAX_REFERENCE_IMAGES})</span>
      </legend>
      {images.length > 0 && (
        <ul className="reference-thumbs" aria-label="Chosen reference pictures">
          {images.map((img, i) => (
            // Pictures can repeat and their order is fixed, so the position is the key.
            <li key={i}>
              <ZoomableImage src={img.src} alt={`Reference picture ${i + 1}`} title={`Reference picture ${i + 1}`} />
              <button
                type="button"
                className="thumb-remove"
                aria-label={`Remove reference picture ${i + 1}`}
                onClick={() => {
                  onChange(images.filter((_, j) => j !== i));
                  setProblem('');
                }}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="caption" role="status">
        {full
          ? `That’s the limit: ${MAX_REFERENCE_IMAGES} of ${MAX_REFERENCE_IMAGES} pictures. Remove one to add another.`
          : `${images.length} of ${MAX_REFERENCE_IMAGES} pictures added.`}
      </p>
      <div className="row">
        <label className={`btn btn-secondary btn-sm file-button ${preparing || full ? 'is-busy' : ''}`}>
          {preparing ? 'Preparing…' : 'Upload pictures'}
          <input
            type="file"
            accept={IMAGE_ACCEPT}
            multiple
            disabled={preparing || full}
            onChange={onFiles}
            aria-label="Upload reference pictures"
          />
        </label>
      </div>
      <div className="inline-field">
        <label htmlFor="feedback-image-link" className="caption">Or add a picture by its web address</label>
        <div className="row nowrap">
          <input
            id="feedback-image-link"
            className="input"
            type="url"
            maxLength={2048}
            value={link}
            disabled={full}
            onChange={(e) => setLink(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addLink();
              }
            }}
            placeholder="https://"
            aria-invalid={badLink ? 'true' : undefined}
          />
          <button type="button" className="btn btn-secondary btn-sm" disabled={full || !link.trim()} onClick={addLink}>Add</button>
        </div>
        {badLink && <span className="field-error">Use a web address that starts with https://</span>}
      </div>
      {problem && <span className="field-warning" role="alert">{problem}</span>}
    </fieldset>
  );
}

/** Client-only: one revision note per allowed revision, so artists are not flooded. */
export function FeedbackBox({ order, busy, onSend }) {
  const [notes, setNotes] = useState('');
  const [images, setImages] = useState([]);
  const max = order.maxRevisionsAllowed;
  const left = Math.max(0, max - order.revisionsUsed);

  if (left === 0) {
    return (
      <div className="composer composer-done">
        <strong>Send Revision / Feedback Note</strong>
        <p className="muted">
          {max === 0
            ? 'This tier does not include revisions.'
            : `You have used all ${max} revisions included in this tier (${order.revisionsUsed} / ${max} used).`}
          {' '}You can still approve the sketch, or open a dispute below if something is wrong.
        </p>
      </div>
    );
  }

  return (
    <form
      className="composer"
      onSubmit={async (e) => {
        e.preventDefault();
        const referenceImages = images.slice(0, MAX_REFERENCE_IMAGES).map((img) => img.src);
        const ok = await onSend({ updateType: 'REVISION_NOTE', notes: notes.trim(), ...(referenceImages.length ? { referenceImages } : {}) });
        if (ok) {
          setNotes('');
          setImages([]);
        }
      }}
    >
      <div className="row-between">
        <strong>Send Revision / Feedback Note</strong>
        <span className="chip chip-peach">{order.revisionsUsed} / {max} revisions used</span>
      </div>
      <p className="caption">
        Gather your thoughts into one clear note. Each note uses one of your {max} revisions, and you have {left} left.
      </p>
      <div className="field">
        <label htmlFor="feedback-notes">What would you like changed?</label>
        <textarea
          id="feedback-notes"
          className="textarea fixed rows-4"
          rows={4}
          required
          minLength={10}
          maxLength={LIMITS.revisionNote}
          aria-describedby="feedback-notes-count"
          value={notes}
          onChange={(e) => setNotes((prev) => clampText(prev, e.target.value, LIMITS.revisionNote))}
          placeholder="For example: could the crab hold a teacup instead of a pen, and the background be warmer?"
        />
        <div className="field-foot">
          <span className="caption">At least 10 characters.</span>
          <CharCount id="feedback-notes-count" fieldId="feedback-notes" count={notes.length} max={LIMITS.revisionNote} />
        </div>
      </div>
      <ReferencePicker images={images} onChange={setImages} disabled={busy} />
      <div>
        <button className="btn btn-primary" type="submit" disabled={busy || notes.trim().length < 10}>
          {busy ? 'Sending…' : `Send note (uses 1 of ${left} left)`}
        </button>
      </div>
    </form>
  );
}

const ARTIST_TYPES = ['SKETCH', 'WIP_PROGRESS', 'BONUS_WIP'];

/** Artist-only: post a sketch or WIP milestone. Before the deposit, only the initial sketch. */
export function ArtistUpdateBox({ order, busy, onSend }) {
  const preDeposit = order.status === 'PENDING_DEPOSIT';
  const types = preDeposit ? ['SKETCH'] : ARTIST_TYPES;
  const [pickedType, setType] = useState(preDeposit || order.status === 'SKETCH_REVIEW' ? 'SKETCH' : 'WIP_PROGRESS');
  // The box stays mounted when the order changes status (a background refresh must
  // not wipe a draft), so fall back to an allowed type if the choice no longer is.
  const type = types.includes(pickedType) ? pickedType : types[0];
  const [notes, setNotes] = useState('');
  const [image, setImage] = useState('');
  const [upload, setUpload] = useState(null); // watermarked, downsized data URL
  const [preparing, setPreparing] = useState(false);
  const toast = useToast();

  async function onFile(e) {
    const [file] = e.target.files;
    e.target.value = '';
    if (!file) return;
    setPreparing(true);
    try {
      setUpload(await fileToSketchPreview(file));
      setImage('');
    } catch (err) {
      toast.error(err.message, { title: 'That picture didn’t work' });
    } finally {
      setPreparing(false);
    }
  }

  const needsPicture = preDeposit && !upload; // the initial sketch is always the watermarked upload

  return (
    <form
      className="composer"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!upload && image.trim() && !safeHttpUrl(image)) return;
        const preview = upload || (image.trim() ? safeHttpUrl(image) : null);
        const ok = await onSend({ updateType: type, notes: notes.trim(), ...(preview ? { previewAssetUrl: preview } : {}) });
        if (ok) {
          setNotes('');
          setImage('');
          setUpload(null);
        }
      }}
    >
      <strong>{preDeposit ? 'Post the Initial Sketch' : 'Post Sketch / WIP Update'}</strong>
      {preDeposit && (
        <p className="caption">
          The commissioner sees this before paying the deposit. Uploads get a visible CrabInk watermark and a lower
          resolution, so the sketch can’t be used without paying.
        </p>
      )}
      <fieldset className="segmented" disabled={busy}>
        <legend className="caption">What are you sharing?</legend>
        {types.map((t) => (
          <label key={t} className={type === t ? 'selected' : ''}>
            <input type="radio" name="artist-update-type" value={t} checked={type === t} onChange={() => setType(t)} />
            {UPDATE_TYPES[t]}
          </label>
        ))}
      </fieldset>
      <div className="field">
        <label htmlFor="artist-update-notes">Notes for the commissioner</label>
        <textarea
          id="artist-update-notes"
          className="textarea fixed rows-4"
          rows={4}
          required
          maxLength={LIMITS.artistUpdateNote}
          aria-describedby="artist-update-notes-count"
          value={notes}
          onChange={(e) => setNotes((prev) => clampText(prev, e.target.value, LIMITS.artistUpdateNote))}
          placeholder="What changed, and anything you would like them to look at."
        />
        <div className="field-foot">
          <span className="caption">Keep it short: one clear note per update.</span>
          <CharCount id="artist-update-notes-count" fieldId="artist-update-notes" count={notes.length} max={LIMITS.artistUpdateNote} />
        </div>
      </div>
      <div className="field">
        <span className="field-label">Watermarked preview {!preDeposit && <span className="caption">(optional)</span>}</span>
        {upload ? (
          <div className="sketch-upload">
            <ZoomableImage src={upload} alt="Watermarked preview to post" title="Watermarked preview" caption="This is exactly what the commissioner will see." />
            <button type="button" className="btn btn-tertiary btn-sm" onClick={() => setUpload(null)}>Remove picture</button>
          </div>
        ) : (
          <div className="row">
            <label className={`btn btn-secondary btn-sm file-button ${preparing ? 'is-busy' : ''}`}>
              {preparing ? 'Preparing…' : 'Upload a picture'}
              <input type="file" accept={IMAGE_ACCEPT} disabled={preparing || busy} onChange={onFile} aria-label="Upload a sketch or WIP picture" />
            </label>
          </div>
        )}
        <span className="caption">PNG, JPEG, WebP or GIF up to 10 MB. It is watermarked and shrunk to 960px in your browser.</span>
      </div>
      {!upload && !preDeposit && <ImageLinkField id="artist-update-image" value={image} onChange={setImage} label="Or a preview image link" />}
      <p className="caption">
        {preDeposit
          ? 'The update deadlines start once the deposit is paid.'
          : 'Posting a sketch or WIP moves your next update deadline forward.'}
      </p>
      <div>
        <button className="btn btn-primary" type="submit" disabled={busy || preparing || !notes.trim() || needsPicture}>
          {busy ? 'Posting…' : `Post ${UPDATE_TYPES[type].toLowerCase()}`}
        </button>
      </div>
    </form>
  );
}

/** Posts shown before "Show earlier posts"; older ones stay one click away. */
export const BOARD_RECENT = 4;

function ProgressBoard({ order, updates, currentUserId, isClient, isArtist, busy, onSend, inThreads = false }) {
  const [showAll, setShowAll] = useState(false);
  const active = ACTIVE_STATUSES.includes(order.status);
  const hidden = showAll ? 0 : Math.max(0, updates.length - BOARD_RECENT);
  // Sketch first: the artist posts the initial sketch before the deposit.
  const sketchFirst = order.status === 'PENDING_DEPOSIT';
  let empty = 'No sketches or notes yet.';
  if (sketchFirst && isArtist) empty = 'Nothing posted yet. Upload the initial sketch below; the commissioner pays the deposit after seeing it.';
  else if (sketchFirst) empty = 'The artist’s initial sketch shows up here. You pay the deposit once you have seen it.';
  else if (isArtist && active) empty = 'Nothing posted yet. Share your first sketch below.';
  else if (isClient && active) empty = 'Nothing posted yet. The artist’s sketches and WIPs will show up here.';

  return (
    <section className="board" aria-labelledby="board-title" id="order-posts">
      <div>
        <h3 id="board-title" className="h3-subheading">Posts &amp; artwork</h3>
        <p className="caption">
          Sketches and WIPs from the artist and revision notes from the commissioner, oldest first.
          {!inThreads && (
            <>{' '}For the back-and-forth, <a href={buildHash('threads', { id: order.id })}>open this conversation in Threads</a>.</>
          )}
        </p>
      </div>
      {hidden > 0 && (
        <button type="button" className="btn btn-tertiary btn-sm board-more" onClick={() => setShowAll(true)}>
          Show {hidden} earlier {hidden === 1 ? 'post' : 'posts'}
        </button>
      )}
      {updates.length === 0 ? <div className="empty-note">{empty}</div> : <Timeline updates={updates} order={order} currentUserId={currentUserId} start={hidden} />}
      {active && isClient && <FeedbackBox order={order} busy={busy} onSend={onSend} />}
      {(active || sketchFirst) && isArtist && <ArtistUpdateBox order={order} busy={busy} onSend={onSend} />}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Final file
// ---------------------------------------------------------------------------
const FINAL_MODES = [
  ['upload', 'Upload the final file'],
  ['link', 'Use a link'],
];

const formatBytes = (n) => {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return `${Math.round((v / (1024 * 1024)) * 10) / 10} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} bytes`;
};

const FINAL_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const finalFileName = (orderId, mimeType) => `crabink-order-${shortId(orderId)}-final.${FINAL_EXT[mimeType] || 'png'}`;

/** Only https links are accepted for the private final file. */
function safeHttpsUrl(value) {
  const url = safeHttpUrl(value);
  return url && url.startsWith('https://') ? url : null;
}

/** The artist's submit form: upload the artwork (default) or share a private https link. */
function FinalPieceForm({ order, busy, runAction }) {
  const [mode, setMode] = useState('upload');
  const [piece, setPiece] = useState(null); // { original, preview, name, size }
  const [link, setLink] = useState('');
  const [linkPreview, setLinkPreview] = useState(null); // watermarked upload for link mode
  const [linkPreviewUrl, setLinkPreviewUrl] = useState('');
  const [preparing, setPreparing] = useState(false);
  const toast = useToast();

  async function prepare(e, makeIt, onReady) {
    const [file] = e.target.files;
    e.target.value = '';
    if (!file) return;
    setPreparing(true);
    try {
      onReady(await makeIt(file));
    } catch (err) {
      toast.error(err.message, { title: 'That picture didn’t work' });
    } finally {
      setPreparing(false);
    }
  }

  const httpsLink = safeHttpsUrl(link);
  const linkError = link.trim() && !httpsLink ? 'Use a private link that starts with https://' : '';
  const previewLink = linkPreviewUrl.trim() ? safeHttpUrl(linkPreviewUrl) : null;
  const linkModePreview = linkPreview || previewLink;
  const ready = mode === 'upload' ? Boolean(piece) : Boolean(httpsLink && linkModePreview);

  return (
    <form
      className="stack"
      aria-label="Submit the final piece"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        const payload = mode === 'upload'
          ? { watermarkPreviewUrl: piece.preview, finalImage: piece.original }
          : { watermarkPreviewUrl: linkModePreview, finalAssetUrl: httpsLink };
        runAction(() => ordersApi.submitDeliverable(order.id, payload), 'Final piece submitted. The commissioner can now pay the final balance to unlock it.');
      }}
    >
      <p className="caption">
        The commissioner sees a watermarked, lower-resolution preview. The full file unlocks for them after they pay the final balance.
      </p>
      <fieldset className="segmented" disabled={busy || preparing}>
        <legend className="caption">How are you delivering it?</legend>
        {FINAL_MODES.map(([value, label]) => (
          <label key={value} className={mode === value ? 'selected' : ''}>
            <input type="radio" name="final-piece-mode" value={value} checked={mode === value} onChange={() => setMode(value)} />
            {label}
          </label>
        ))}
      </fieldset>

      {mode === 'upload' ? (
        <div className="field">
          <span className="field-label">Final artwork</span>
          {piece ? (
            <div className="sketch-upload">
              <ZoomableImage src={piece.preview} alt="Watermarked preview of the final piece to submit" title="Watermarked preview" caption="This is what the commissioner sees until they pay the final balance." />
              <div className="stack">
                <span className="caption"><strong>{piece.name}</strong> · {formatBytes(piece.size)}</span>
                <span className="caption">The original file stays private. Its checksum is computed for you.</span>
                <div>
                  <button type="button" className="btn btn-tertiary btn-sm" onClick={() => setPiece(null)} disabled={busy}>Choose another file</button>
                </div>
              </div>
            </div>
          ) : (
            <div className="row">
              <label className={`btn btn-secondary btn-sm file-button ${preparing ? 'is-busy' : ''}`}>
                {preparing ? 'Preparing…' : 'Choose the final file'}
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  disabled={preparing || busy}
                  aria-label="Upload the final artwork"
                  onChange={(e) => prepare(e, fileToFinalPiece, setPiece)}
                />
              </label>
            </div>
          )}
          <span className="caption">PNG, JPEG, WebP or GIF up to 8 MB. The watermarked preview is made in your browser.</span>
        </div>
      ) : (
        <>
          <div className="field">
            <label htmlFor="deliv-link">Private link to the final file</label>
            <input
              id="deliv-link"
              className="input"
              type="url"
              maxLength={2048}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="https://"
              aria-invalid={linkError ? 'true' : undefined}
              aria-describedby={linkError ? 'deliv-link-error' : undefined}
            />
            {linkError && <span id="deliv-link-error" className="field-error" role="alert">{linkError}</span>}
            <span className="caption">Shown to the commissioner only after the final payment.</span>
          </div>
          <div className="field">
            <span className="field-label">Watermarked preview</span>
            {linkPreview ? (
              <div className="sketch-upload">
                <ZoomableImage src={linkPreview} alt="Watermarked preview of the final piece to submit" title="Watermarked preview" caption="This is what the commissioner sees until they pay the final balance." />
                <button type="button" className="btn btn-tertiary btn-sm" onClick={() => setLinkPreview(null)} disabled={busy}>Remove picture</button>
              </div>
            ) : (
              <div className="row">
                <label className={`btn btn-secondary btn-sm file-button ${preparing ? 'is-busy' : ''}`}>
                  {preparing ? 'Preparing…' : 'Upload a picture to watermark'}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    disabled={preparing || busy}
                    aria-label="Upload a picture for the watermarked preview"
                    onChange={(e) => prepare(e, (file) => fileToSketchPreview(file), (src) => { setLinkPreview(src); setLinkPreviewUrl(''); })}
                  />
                </label>
              </div>
            )}
          </div>
          {!linkPreview && <ImageLinkField id="deliv-preview-link" value={linkPreviewUrl} onChange={setLinkPreviewUrl} label="Or a watermarked preview link" optional={false} />}
        </>
      )}

      <div>
        <button className="btn btn-primary" type="submit" disabled={busy || preparing || !ready}>
          {busy ? 'Submitting…' : 'Submit final piece'}
        </button>
      </div>
    </form>
  );
}

/**
 * The uploaded, unwatermarked final file, fetched with the session cookie and
 * shown from a local blob: URL that is released on unmount. The API decides who
 * may have it: the order's artist at any time, the client only once the order
 * is COMPLETED and paid in full.
 */
export function FinalFileView({ order, file, caption }) {
  const [state, setState] = useState({ url: null, error: null, loading: true });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    let objectUrl = null;
    setState({ url: null, error: null, loading: true });
    ordersApi.getDeliverableFile(order.id)
      .then((blob) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ url: objectUrl, error: null, loading: false });
      })
      .catch((err) => {
        if (alive) setState({ url: null, error: err, loading: false });
      });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [order.id, attempt]);

  const name = finalFileName(order.id, file.mimeType);
  const details = `${file.width} × ${file.height} px · ${formatBytes(file.byteSize)}`;
  if (state.loading) return <p className="caption" role="status">Loading the final file…</p>;
  if (state.error) {
    return (
      <div className="alert alert-error" role="alert">
        <div>The final file could not be loaded: {state.error.message}</div>
        <div><button type="button" className="btn btn-tertiary btn-sm" onClick={() => setAttempt((n) => n + 1)}>Try again</button></div>
      </div>
    );
  }
  return (
    <div className="stack">
      <figure className="update-preview">
        <ZoomableImage src={state.url} alt="Final piece, full resolution" title="Final piece" caption={details} />
        <figcaption className="caption">{caption || 'Full resolution, no watermark'} · {details}</figcaption>
      </figure>
      <div>
        <a className="btn btn-primary btn-sm" href={state.url} download={name}>Download final file</a>
      </div>
    </div>
  );
}

/** The artist's own view: their real file first, plus how the commissioner sees it. */
function ArtistFinalView({ order, deliverable, file, finalLink }) {
  const paid = Boolean(deliverable.unlocked);
  const balance = formatCents(order.finalAmountCents);
  return (
    <div className="stack">
      {file && <FinalFileView order={order} file={file} caption="Your final piece, as uploaded" />}
      {finalLink && (
        <div className="alert alert-success">
          <span>Your final file: </span>
          <a href={finalLink} target="_blank" rel="noopener noreferrer">Open final file</a>
        </div>
      )}
      {!file && !finalLink && <p className="caption">Your final file was delivered through a private storage location.</p>}

      <div className="alert alert-info" role="note">
        {paid
          ? 'The commissioner has paid the final balance, so the full file is unlocked for them too.'
          : `The watermarked preview is shown to the commissioner until they pay the remaining 50% balance (${balance}). Once paid, the full file unlocks for them.`}
      </div>

      {!paid && (
        <details className="commissioner-view">
          <summary>See what the commissioner sees</summary>
          <PreviewLink
            url={deliverable.watermarkPreviewUrl}
            label="Watermarked preview of the final piece"
            caption="What the commissioner sees until they pay the final balance."
          />
        </details>
      )}

      {deliverable.finalFileSha256 && <div className="caption mono">SHA-256: {deliverable.finalFileSha256}</div>}
    </div>
  );
}

/** The commissioner's view: the watermarked preview until paid, then the full file. */
function ClientFinalView({ order, deliverable, file, finalLink, isClient, busy, runAction, onDeliverable }) {
  const unlocked = Boolean(deliverable.unlocked) && order.status === 'COMPLETED';
  const legacyKey = !file && !finalLink ? deliverable.finalAssetKey : null;
  return (
    <div className="stack">
      <PreviewLink
        url={deliverable.watermarkPreviewUrl}
        label="Watermarked preview of the final piece"
        caption={deliverable.unlocked ? 'The full file is unlocked below.' : 'The full file unlocks after the final payment.'}
      />

      {unlocked && file && isClient && <FinalFileView order={order} file={file} />}
      {unlocked && file && !isClient && <p className="caption">Only the commissioner and the artist can open the final file.</p>}
      {deliverable.unlocked && finalLink && (
        <div className="alert alert-success">
          <a href={finalLink} target="_blank" rel="noopener noreferrer">Open final file</a>
        </div>
      )}
      {deliverable.unlocked && legacyKey && (
        <div className="alert alert-success">
          <div><strong>Your file:</strong> <code className="mono">{legacyKey}</code></div>
        </div>
      )}
      {!deliverable.unlocked && <p className="caption">The full file appears here after the final payment.</p>}

      {deliverable.unlocked && deliverable.finalFileSha256 && (
        <div className="caption mono">SHA-256: {deliverable.finalFileSha256}</div>
      )}

      {isClient && deliverable.unlocked && !file && (
        <div>
          <button
            type="button"
            className="btn btn-tertiary btn-sm"
            disabled={busy}
            onClick={() => runAction(async () => {
              onDeliverable(await ordersApi.getDeliverable(order.id, { requireUnlocked: true }));
            }, 'Your download is unlocked and ready.')}
          >
            Check download access
          </button>
        </div>
      )}
    </div>
  );
}

function DeliverableSection({ order, deliverable, isArtist, isClient, busy, runAction, onDeliverable }) {
  const canSubmit = !deliverable && isArtist && order.status === 'IN_PROGRESS';
  if (!deliverable && !canSubmit) return null;

  const file = deliverable?.finalFile || null;
  const finalLink = deliverable?.finalAssetUrl ? safeHttpsUrl(deliverable.finalAssetUrl) : null;

  let chip = null;
  if (deliverable && isArtist) {
    chip = deliverable.unlocked
      ? { tone: 'chip-success', text: 'Paid in full' }
      : { tone: 'chip-gold', text: 'Awaiting the final payment' };
  } else if (deliverable) {
    chip = deliverable.unlocked
      ? { tone: 'chip-success', text: 'Unlocked' }
      : { tone: 'chip-gold', text: 'Locked until the final payment' };
  }

  return (
    <section className="surface-panel" aria-labelledby="deliverable-title">
      <div className="row-between">
        <h3 id="deliverable-title" className="h3-subheading">Final piece</h3>
        {chip && <span className={`chip ${chip.tone}`}>{chip.text}</span>}
      </div>

      {canSubmit && <FinalPieceForm order={order} busy={busy} runAction={runAction} />}

      {deliverable && isArtist && <ArtistFinalView order={order} deliverable={deliverable} file={file} finalLink={finalLink} />}
      {deliverable && !isArtist && (
        <ClientFinalView
          order={order}
          deliverable={deliverable}
          file={file}
          finalLink={finalLink}
          isClient={isClient}
          busy={busy}
          runAction={runAction}
          onDeliverable={onDeliverable}
        />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Help: disputes and cancelling
// ---------------------------------------------------------------------------
function DisputeCard({ dispute, order, currentUserId }) {
  const status = DISPUTE_STATUS[dispute.resolutionStatus] || { label: dispute.resolutionStatus, chip: 'chip-gold' };
  let by = 'Someone';
  if (dispute.openedByUserId === currentUserId) by = 'You';
  else if (dispute.openedByUserId === order.artistId) by = 'The artist';
  else if (dispute.openedByUserId === order.clientId) by = 'The commissioner';
  return (
    <div className="dispute-card">
      <div className="row-between">
        <strong>{DISPUTE_REASONS[dispute.reasonCode] || dispute.reasonCode}</strong>
        <span className={`chip ${status.chip}`}>{status.label}</span>
      </div>
      <span className="caption">{by} opened this on {formatWhen(dispute.createdAt)}</span>
      <p>{dispute.details}</p>
      {dispute.resolutionNotes && <p className="caption">Outcome: {dispute.resolutionNotes}</p>}
    </div>
  );
}

function DisputePanel({ order, busy, runAction, onDone }) {
  const [reason, setReason] = useState('QUALITY_MISMATCH');
  const [details, setDetails] = useState('');
  const selectRef = useRef(null);
  useEffect(() => selectRef.current?.focus(), []);

  return (
    <form
      className="dispute-panel"
      aria-labelledby="dispute-title"
      onSubmit={async (e) => {
        e.preventDefault();
        const ok = await runAction(
          () => ordersApi.openDispute(order.id, { reasonCode: reason, details: details.trim() }),
          'Your dispute is open. The order is paused while the Crab Court checks the dispute.',
        );
        if (ok) onDone();
      }}
    >
      <h4 id="dispute-title" className="h3-subheading">Open a dispute</h4>
      <p className="caption">
        This pauses the order for both of you while the Crab Court reviews what happened. Try a revision note first if it is about changes to the art.
      </p>
      <div className="field">
        <label htmlFor="disp-reason">What went wrong?</label>
        <select id="disp-reason" ref={selectRef} className="select" value={reason} onChange={(e) => setReason(e.target.value)}>
          {Object.entries(DISPUTE_REASONS).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
        </select>
      </div>
      <div className="field">
        <label htmlFor="disp-details">Details</label>
        <textarea
          id="disp-details"
          className="textarea"
          required
          minLength={10}
          maxLength={5000}
          value={details}
          onChange={(e) => setDetails(e.target.value)}
          placeholder="Explain what happened, with dates if you can (at least 10 characters)."
        />
        <LimitNote htmlFor="disp-details" />
      </div>
      <div className="row">
        <button className="btn btn-primary" type="submit" disabled={busy || details.trim().length < 10}>
          {busy ? 'Submitting…' : 'Submit Dispute'}
        </button>
        <button type="button" className="btn btn-tertiary" disabled={busy} onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

function CancelPanel({ order, busy, runAction }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  if (!open) {
    return <button type="button" className="btn btn-tertiary btn-sm" onClick={() => setOpen(true)}>Cancel this order</button>;
  }
  return (
    <div className="dispute-panel">
      <strong>Cancel this order?</strong>
      <p className="caption">Nothing has been paid yet, so cancelling simply closes the order.</p>
      <div className="field">
        <label htmlFor="cancel-reason">Reason <span className="caption">(optional)</span></label>
        <input id="cancel-reason" className="input" type="text" maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
        <LimitNote htmlFor="cancel-reason" />
      </div>
      <div className="row">
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={() => runAction(
            () => ordersApi.transition(order.id, { action: 'CANCEL', ...(reason.trim() ? { reason: reason.trim() } : {}) }),
            'Order cancelled.',
          )}
        >
          Yes, cancel order
        </button>
        <button type="button" className="btn btn-tertiary" disabled={busy} onClick={() => setOpen(false)}>Keep order</button>
      </div>
    </div>
  );
}


// ---------------------------------------------------------------------------
// Slide-over drawer
// ---------------------------------------------------------------------------
export const DRAWER_MS = 320; // keep in sync with .drawer / .drawer-backdrop transitions in index.css
const DRAWER_FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], summary, [tabindex="0"]';

/**
 * Right-hand panel. `open` drives the slide; the parent keeps it mounted for
 * DRAWER_MS after `open` turns false so the exit animation can finish.
 */
export function OrderDrawer({ open, onRequestClose, returnFocusTo, children }) {
  const [shown, setShown] = useState(false);
  const panelRef = useRef(null);
  const returnRef = useRef(returnFocusTo);
  const closeRef = useRef(onRequestClose);
  closeRef.current = onRequestClose;

  // Slide in on the frame after mounting so the transition runs; slide out when closed.
  useEffect(() => {
    if (!open) {
      setShown(false);
      return undefined;
    }
    const raf = window.requestAnimationFrame || ((fn) => setTimeout(fn, 16));
    const cancel = window.cancelAnimationFrame || clearTimeout;
    const frame = raf(() => setShown(true));
    return () => cancel(frame);
  }, [open]);

  // While mounted: the page behind stops scrolling, focus moves in, and returns
  // to the card's button (or whatever had focus) once the drawer is gone.
  useEffect(() => {
    const opener = returnRef.current || document.activeElement;
    const { overflow } = document.body.style;
    document.body.style.overflow = 'hidden';
    panelRef.current?.focus();
    const onKey = (e) => {
      // The checkout dialog handles its own Escape and marks it handled.
      if (e.key === 'Escape' && !e.defaultPrevented) closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, []);

  function onKeyDown(e) {
    if (e.key !== 'Tab') return;
    const items = [...panelRef.current.querySelectorAll(DRAWER_FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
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
    <div className={`drawer-root ${shown ? 'open' : ''}`}>
      <div className="drawer-backdrop" aria-hidden="true" onMouseDown={() => closeRef.current()} />
      <div
        ref={panelRef}
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="order-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** Quick links to the sections of Order details, so nothing gets buried. */
function JumpBar({ items }) {
  function jump(id) {
    const el = document.getElementById(id);
    if (!el) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView?.({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  }
  return (
    <nav className="jump-bar" aria-label="Order sections">
      {items.map(([id, label]) => (
        <button key={id} type="button" className="jump-chip" onClick={() => jump(id)}>{label}</button>
      ))}
    </nav>
  );
}

function CloseButton({ onClick }) {
  return (
    <button type="button" className="drawer-close" aria-label="Close details" onClick={onClick}>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
        <path d="M6 6l12 12M18 6 6 18" />
      </svg>
      <span>Close</span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// One order
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Archive / delete (only the signed-in user's own view of the order changes)
// ---------------------------------------------------------------------------
/** Orders with no open work or payment: the only ones that can be archived. */
export const SHELVABLE_STATUSES = ['COMPLETED', 'CANCELLED', 'DISPUTED'];
/** A disputed order stays visible until the Crab Court rules: archive yes, delete no (the API answers 409). */
export const DELETABLE_STATUSES = ['COMPLETED', 'CANCELLED'];
export const DISPUTED_DELETE_NOTE = 'You can delete this order once the Crab Court resolves the dispute. Until then it stays visible to both of you; you can archive it.';

/**
 * Archive / Restore and Delete (with a confirmation step) for one order.
 * `onDone(action)` runs after the API call worked: 'archived' | 'restored' | 'deleted'.
 */
function ShelfActions({ order, archived, onDone }) {
  const [busy, setBusy] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const toast = useToast();

  async function run(kind) {
    setBusy(kind);
    try {
      if (kind === 'archive') {
        await ordersApi.archive(order.id);
        toast.success('Find it any time under Archived in My Orders.', { title: 'Order archived' });
        onDone('archived');
      } else if (kind === 'restore') {
        await ordersApi.unarchive(order.id);
        toast.success('It is back with your active orders.', { title: 'Order restored' });
        onDone('restored');
      } else {
        await ordersApi.remove(order.id);
        toast.success('It was removed from your account. The other person’s copy is not affected.', { title: 'Order deleted' });
        onDone('deleted');
      }
    } catch (err) {
      toast.error(err, { title: kind === 'delete' ? 'Couldn’t delete the order' : 'Couldn’t update the order' });
      setBusy(null);
      return;
    }
    setBusy(null);
    setConfirming(false);
  }

  if (confirming) {
    return (
      <div className="shelf-confirm" role="group" aria-label="Confirm delete">
        <p className="caption">
          Delete this order from your account? You won’t be able to open it again. The other person keeps their copy,
          and payments stay in your funds history.
        </p>
        <div className="row">
          <button type="button" className={`btn btn-danger btn-sm`} onClick={() => run('delete')} disabled={busy !== null}>
            {busy === 'delete' ? 'Deleting…' : 'Delete for me'}
          </button>
          <button type="button" className={`btn btn-tertiary btn-sm`} onClick={() => setConfirming(false)} disabled={busy !== null}>
            Keep it
          </button>
        </div>
      </div>
    );
  }
  const deletable = DELETABLE_STATUSES.includes(order.status);
  const noteId = `shelf-delete-note-${order.id}`;
  return (
    <div className="stack tight">
      <div className="row shelf-actions">
        {archived ? (
          <button type="button" className={`btn btn-secondary btn-sm`} onClick={() => run('restore')} disabled={busy !== null}>
            {busy === 'restore' ? 'Restoring…' : 'Restore'}
          </button>
        ) : (
          <button type="button" className={`btn btn-secondary btn-sm`} onClick={() => run('archive')} disabled={busy !== null}>
            {busy === 'archive' ? 'Archiving…' : 'Archive'}
          </button>
        )}
        <button
          type="button"
          className={`btn btn-tertiary btn-sm shelf-delete`}
          onClick={() => setConfirming(true)}
          disabled={busy !== null || !deletable}
          aria-describedby={deletable ? undefined : noteId}
        >
          Delete
        </button>
      </div>
      {!deletable && <p id={noteId} className="caption shelf-note">{DISPUTED_DELETE_NOTE}</p>}
    </div>
  );
}

/** `inThreads`: shown as a modal over Threads, so it does not link back to Threads. */
export function OrderWorkspace({ orderId, currentUser, onChanged, onActivity, onClose, inThreads = false }) {
  const [order, setOrder] = useState(null);
  const [updates, setUpdates] = useState([]);
  const [deliverable, setDeliverable] = useState(null);
  const [disputes, setDisputes] = useState([]);
  const toast = useToast();
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [artist, setArtist] = useState(null);
  const [checkout, setCheckout] = useState(null); // 'deposit' | 'final'
  const [disputeOpen, setDisputeOpen] = useState(false);
  const payButtonRef = useRef(null); // focus goes back here when checkout closes
  const payFinalRef = useRef(null); // the "Pay Final Balance" button, for the jump link
  // Near-real-time sync: the other party's sketches, notes and payments show up
  // without a reload, but never at the cost of what this person is typing.
  const [pending, setPending] = useState(false); // news held back while editing
  const bodyRef = useRef(null);
  const orderRef = useRef(null);
  orderRef.current = order;
  const quietBlockedRef = useRef(null); // "is a refresh unsafe right now?"
  const loadSeq = useRef(0);
  const ticks = useRef(0);

  /**
   * True when applying `next` now could disrupt the person: a field in this order
   * is focused, or a draft is waiting and the change would reshape the forms
   * (status, dispute or final piece), which can unmount them.
   */
  const editingBlocks = useCallback((next) => {
    const root = bodyRef.current;
    if (!root) return false;
    const el = document.activeElement;
    if (el && root.contains(el) && el.matches('input, textarea, select')) return true;
    const current = orderRef.current;
    const reshapes = !current || current.status !== next.status || current.hasActiveDispute !== next.hasActiveDispute
      || Boolean(current.deliverable) !== Boolean(next.deliverable);
    return reshapes && hasDraft(root);
  }, []);

  /**
   * Full load of the order, its updates, disputes and final piece. `quiet` loads
   * come from the background refresh: they hold back while the person is editing
   * and leave errors to the next try. Only the newest load is ever applied.
   */
  const load = useCallback(async ({ quiet = false, detail: known = null } = {}) => {
    const seq = ++loadSeq.current;
    try {
      const [detail, updatesRes, disputesRes] = await Promise.all([
        known || ordersApi.getById(orderId),
        ordersApi.listUpdates(orderId, { limit: 50 }),
        ordersApi.getDisputes(orderId),
      ]);
      let deliv = null;
      if (detail.deliverable) {
        try {
          deliv = await ordersApi.getDeliverable(orderId);
        } catch {
          deliv = detail.deliverable;
        }
      }
      if (seq !== loadSeq.current) return false; // a newer load already started
      if (quiet && (quietBlockedRef.current?.() || editingBlocks(detail))) {
        setPending(true);
        return false;
      }
      setOrder(keepIfSame(detail));
      setUpdates(keepIfSame(updatesRes.items || []));
      setDisputes(keepIfSame(disputesRes.items || []));
      setDeliverable(keepIfSame(deliv));
      setLoadError(null);
      setPending(false);
      return true;
    } catch (err) {
      if (quiet) throw err; // the poller backs off on 429; the screen keeps its data
      if (seq === loadSeq.current) setLoadError(err);
      return false;
    }
  }, [orderId, editingBlocks]);

  useEffect(() => {
    load();
  }, [load]);

  const artistId = order?.artistId;
  useEffect(() => {
    if (!artistId) return undefined;
    let active = true;
    getArtist(artistId).then((a) => active && setArtist(a)).catch(() => {});
    return () => {
      active = false;
    };
  }, [artistId]);

  // While this person's own action or checkout is in flight, the refresh waits.
  quietBlockedRef.current = () => busy || Boolean(checkout);

  /** One cheap check per tick; the full reload only runs when something changed. */
  const poll = useCallback(async () => {
    if (!orderRef.current || quietBlockedRef.current()) return;
    ticks.current += 1;
    const detail = await ordersApi.getById(orderId);
    const changed = orderSummary(detail) !== orderSummary(orderRef.current);
    if (!changed && !pending && ticks.current % FULL_REFRESH_EVERY !== 0) return;
    if (quietBlockedRef.current() || editingBlocks(detail)) {
      if (changed) setPending(true);
      return;
    }
    const applied = await load({ quiet: true, detail });
    if (applied && changed) onActivity?.();
  }, [orderId, load, editingBlocks, pending, onActivity]);
  usePolling(poll, { interval: ORDER_POLL_MS, enabled: Boolean(order) });

  /** Runs an API call, then refreshes; resolves true when it worked. */
  async function runAction(fn, message) {
    setBusy(true);
    try {
      await fn();
      await Promise.all([load(), onChanged()]);
      toast.success(message);
      return true;
    } catch (err) {
      toast.error(err);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function onPaid(milestone, amount) {
    setCheckout(null);
    await Promise.all([load(), onChanged()]);
    toast.show({
      variant: 'success',
      celebrate: true,
      title: milestone === 'deposit' ? 'Deposit received, thank you!' : 'All paid up!',
      message: milestone === 'deposit'
        ? `Your ${formatCents(amount)} deposit went through. ${artist?.displayName || 'The artist'} can start on the full piece now.`
        : `Your ${formatCents(amount)} final payment went through, and your finished piece is unlocked below.`,
    });
  }

  if (!order) {
    return (
      <>
        <header className="drawer-head">
          <h2 id="order-title" className="h2-heading">Order details</h2>
          {/* Same shape as the loaded header, so the × button stays the same element (and keeps focus) once the order arrives. */}
          <div className="drawer-head-actions">
            {null}
            <CloseButton onClick={onClose} />
          </div>
        </header>
        <div className="drawer-body">
          {loadError ? (
            <>
              <ErrorBanner error={loadError} />
              <div><button type="button" className="btn btn-secondary" onClick={load}>Try again</button></div>
            </>
          ) : <p className="caption">Loading order…</p>}
        </div>
      </>
    );
  }

  const userId = currentUser?.id;
  const isClient = order.clientId === userId;
  const isArtist = order.artistId === userId;
  // Non-participants (ADMIN) get a read-only view; the API rejects their writes with 403.
  const isParticipant = isClient || isArtist;
  const hasSketch = updates.some((u) => u.updateType === 'SKETCH');
  const canCancel = isParticipant && order.status === 'PENDING_DEPOSIT';
  const canDispute = isParticipant && !order.hasActiveDispute && DISPUTABLE_STATUSES.includes(order.status)
    && !disputes.some((d) => ['OPEN', 'UNDER_REVIEW'].includes(d.resolutionStatus));
  const tierTitle = artist?.tiers?.find((t) => t.id === order.tierId)?.title;
  const artistName = order.parties?.artist.displayName || artist?.displayName;
  const hasFinal = Boolean(deliverable) || (isArtist && order.status === 'IN_PROGRESS');
  const hasHelp = disputes.length > 0 || canDispute || canCancel;
  // The commissioner still owes the final balance: offer a shortcut back up to the pay button.
  const finalPaymentDue = isClient && !isArtist && order.status === 'AWAITING_FINAL_PAYMENT' && !order.finalPaid;
  function jumpToFinalPayment() {
    const button = payFinalRef.current;
    if (!button) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    button.scrollIntoView?.({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
    button.focus({ preventScroll: true });
  }

  return (
    <>
      <header className="drawer-head">
        <div>
          <div className="row">
            <h2 id="order-title" className="h2-heading">Order details</h2>
            <span className={`chip ${statusChip(order.status)}`}>{statusLabel(order.status)}</span>
          </div>
          <span className="caption">
            Order #{shortId(order.id)} · placed {formatWhen(order.createdAt)}
            {isClient && ' · you are the commissioner'}
            {isArtist && ' · you are the artist'}
          </span>
          <OrderPeople order={order} currentUserId={userId} artistName={artistName} />
        </div>
        <div className="drawer-head-actions">
          {isParticipant && !inThreads && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('threads', { id: order.id })}>
              Open in Threads
            </button>
          )}
          <CloseButton onClick={onClose} />
        </div>
      </header>

      <div className="drawer-body" ref={bodyRef}>
        {pending && (
          <div className="sync-note" role="status">
            <span>There’s new activity on this order. It will appear once you finish typing.</span>
            <button type="button" className="btn btn-tertiary btn-sm" onClick={() => load()}>Show it now</button>
          </div>
        )}
        <div className="order-layout">
          <div className="order-main">
            <JumpBar
              items={[
                ['order-summary', 'Brief & payments'],
                hasFinal && ['deliverable-title', 'Final piece'],
                ['order-posts', `Posts & artwork (${updates.length})`],
                hasHelp && ['order-help', 'Help'],
              ].filter(Boolean)}
            />
            <NextStep
              order={order}
              isClient={isClient}
              isArtist={isArtist}
              hasSketch={hasSketch}
              artistName={artistName}
              busy={busy}
              onPay={(milestone, button) => {
                payButtonRef.current = button;
                setCheckout(milestone);
              }}
              onApprove={() => runAction(
                () => ordersApi.transition(order.id, { action: 'APPROVE_SKETCH' }),
                'Sketch approved. The artist can start on the full piece.',
              )}
              payFinalRef={payFinalRef}
            />

            <BriefCard order={order} artistName={artistName} tierTitle={tierTitle} />

            <DeliverableSection
              order={order}
              deliverable={deliverable}
              isArtist={isArtist}
              isClient={isClient}
              busy={busy}
              runAction={runAction}
              onDeliverable={setDeliverable}
            />

            <ProgressBoard
              inThreads={inThreads}
              order={order}
              updates={updates}
              currentUserId={userId}
              isClient={isClient}
              isArtist={isArtist}
              busy={busy}
              onSend={(payload) => runAction(
                () => ordersApi.createUpdate(order.id, payload),
                payload.updateType === 'REVISION_NOTE' ? 'Your note was sent to the artist.' : 'Your update was posted.',
              )}
            />

            {hasHelp && (
              <section className="help-section" aria-label="Help with this order" id="order-help">
                {disputes.length > 0 && (
                  <>
                    <h3 className="h3-subheading">Disputes</h3>
                    {disputes.map((d) => <DisputeCard key={d.id} dispute={d} order={order} currentUserId={userId} />)}
                  </>
                )}
                {canDispute && !disputeOpen && (
                  <button type="button" className="btn btn-tertiary btn-sm help-button" onClick={() => setDisputeOpen(true)}>
                    Need help? Open a Dispute
                  </button>
                )}
                {canDispute && disputeOpen && (
                  <DisputePanel order={order} busy={busy} runAction={runAction} onDone={() => setDisputeOpen(false)} />
                )}
                {canCancel && <CancelPanel order={order} busy={busy} runAction={runAction} />}
              </section>
            )}

            {finalPaymentDue && (
              <div className="pay-jump-row">
                <button type="button" className="link-button pay-jump" onClick={jumpToFinalPayment}>
                  Pay final balance <span aria-hidden="true">↑</span>
                </button>
              </div>
            )}

            {isParticipant && SHELVABLE_STATUSES.includes(order.status) && (
              <section className="shelf-section" aria-labelledby="shelf-title">
                <h3 id="shelf-title" className="h3-subheading">Tidy up</h3>
                <p className="caption">
                  {order.archived
                    ? 'This order is archived: it is hidden from your active orders. Restore it any time.'
                    : 'Archive keeps this order for reference but hides it from your active list. Delete removes it from your account.'}
                </p>
                <ShelfActions
                  order={order}
                  archived={order.archived}
                  onDone={async (action) => {
                    if (action === 'deleted') {
                      onClose();
                      onChanged();
                    } else {
                      await Promise.all([load(), onChanged()]);
                    }
                  }}
                />
              </section>
            )}
          </div>
        </div>
      </div>

      {checkout && (
        <CheckoutDialog
          order={order}
          milestone={checkout}
          artistName={artistName}
          tierTitle={tierTitle}
          returnFocusTo={payButtonRef.current}
          onClose={() => setCheckout(null)}
          onPaid={onPaid}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export default function OrdersView({ currentUser, initialOrderId }) {
  const [orders, setOrders] = useState([]);
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('');
  const [shelf, setShelf] = useState('active'); // 'active' | 'archived'
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  // The open order follows the URL (#/orders/<id>), so Back closes the drawer and
  // links from other pages open it. `shownId` outlives `drawerOpen` by DRAWER_MS
  // so the drawer can slide out before it unmounts.
  const [shownId, setShownId] = useState(initialOrderId || null);
  const [drawerOpen, setDrawerOpen] = useState(Boolean(initialOrderId));
  const openerRef = useRef(null);

  useEffect(() => {
    if (initialOrderId) {
      setShownId(initialOrderId);
      setDrawerOpen(true);
      return undefined;
    }
    setDrawerOpen(false);
    const timer = setTimeout(() => setShownId(null), DRAWER_MS);
    return () => clearTimeout(timer);
  }, [initialOrderId]);

  const closeDrawer = useCallback(() => navigate('orders'), []);

  const listSeq = useRef(0); // a filter change outdates quiet refreshes already in flight
  const loadOrders = useCallback(async () => {
    if (!currentUser) return;
    listSeq.current += 1;
    setLoading(true);
    setError(null);
    try {
      const res = await ordersApi.list({ role: roleFilter, status: statusFilter || undefined, archived: shelf === 'archived' ? true : undefined, limit: 30 });
      setOrders(res.items || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [currentUser, roleFilter, statusFilter, shelf]);

  useEffect(() => {
    loadOrders();
  }, [loadOrders]);

  /** Background refresh of the list: no spinner, no error banner, no re-render if unchanged. */
  const refreshQuietly = useCallback(async () => {
    if (!currentUser) return;
    const seq = listSeq.current;
    const res = await ordersApi.list({ role: roleFilter, status: statusFilter || undefined, archived: shelf === 'archived' ? true : undefined, limit: 30 });
    if (seq === listSeq.current) setOrders(keepIfSame(res.items || []));
  }, [currentUser, roleFilter, statusFilter, shelf]);
  // With the drawer open, the drawer's own refresh updates the list when it sees news.
  usePolling(refreshQuietly, { interval: ORDER_LIST_POLL_MS, enabled: Boolean(currentUser) && !drawerOpen });
  const onActivity = useCallback(() => {
    refreshQuietly().catch(() => {});
  }, [refreshQuietly]);

  const artists = useArtistDetails(orders.map((o) => o.artistId), 20);

  return (
    <div className="stack orders-page">
      <div className="row-between">
        <div>
          <h1 className="h1-display">My Orders</h1>
          <p className="muted">Everything you have commissioned or are making, in one place.</p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={loadOrders} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      <div className="segmented shelf-tabs" role="group" aria-label="Which orders">
        {[['active', 'Active orders'], ['archived', 'Archived']].map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={`btn btn-sm ${shelf === value ? 'btn-secondary selected' : 'btn-tertiary'}`}
            aria-pressed={shelf === value}
            onClick={() => setShelf(value)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="surface-panel">
        <div className="grid-2">
          <div className="field">
            <label htmlFor="order-role-filter">Show</label>
            <select id="order-role-filter" className="select" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)}>
              <option value="all">Everything</option>
              <option value="client">Commissions I bought</option>
              <option value="artist">Commissions I&apos;m making</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="order-status-filter">Status</label>
            <select id="order-status-filter" className="select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">Any status</option>
              {Object.entries(ORDER_STATUS).map(([code, s]) => <option key={code} value={code}>{s.label}</option>)}
            </select>
          </div>
        </div>
      </div>

      {orders.length === 0 && !loading ? (
        <div className="empty-note">
          {shelf === 'archived'
            ? 'No archived orders. Archive a completed, cancelled or disputed order to tuck it away here.'
            : 'No orders match these filters yet. Browse Commissions to find an artist you love.'}
        </div>
      ) : (
        <div className="grid-3">
          {orders.map((ord) => {
            const selected = shownId === ord.id;
            const mine = ord.artistId === currentUser?.id;
            return (
              <div key={ord.id} className={`surface-panel order-card ${selected ? 'selected' : ''}`}>
                <div className="row-between">
                  <span className={`chip ${statusChip(ord.status)}`}>{statusLabel(ord.status)}</span>
                  <strong>{formatCents(ord.agreedPriceCents)}</strong>
                </div>
                <p className="order-card-brief">{ord.briefSummary}</p>
                <OrderPeople
                  order={ord}
                  currentUserId={currentUser?.id}
                  artistName={artists[ord.artistId]?.displayName}
                  className="order-people caption"
                />
                <div className="caption">
                  {mine ? 'You are the artist' : 'You commissioned this'} · {new Date(ord.createdAt).toLocaleDateString()}
                </div>
                <div className="caption">
                  Deposit {ord.depositPaid ? 'paid' : 'not paid'} · Final {ord.finalPaid ? 'paid' : 'not paid'}
                </div>
                <button
                  type="button"
                  className={`btn btn-sm ${selected ? 'btn-secondary' : 'btn-primary'}`}
                  aria-pressed={selected}
                  onClick={(e) => {
                    openerRef.current = e.currentTarget;
                    navigate('orders', { id: ord.id });
                  }}
                >
                  {selected ? 'Viewing' : 'Open order'}
                </button>
                {SHELVABLE_STATUSES.includes(ord.status) && (
                  <ShelfActions
                    order={ord}
                    archived={shelf === 'archived'}
                    onDone={(action) => {
                      if (action === 'deleted' && selected) closeDrawer();
                      loadOrders();
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {shownId && (
        <OrderDrawer open={drawerOpen} onRequestClose={closeDrawer} returnFocusTo={openerRef.current}>
          <OrderWorkspace
            key={shownId}
            orderId={shownId}
            currentUser={currentUser}
            onChanged={loadOrders}
            onActivity={onActivity}
            onClose={closeDrawer}
          />
        </OrderDrawer>
      )}
    </div>
  );
}
