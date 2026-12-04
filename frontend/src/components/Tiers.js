import React, { useCallback, useEffect, useState } from 'react';
import { artistsApi, formatCents, tiersApi } from '../api/client';
import { forgetArtist } from '../lib/marketplace';
import { LIMITS, clampText, overLimitMessage } from '../lib/limits';
import CharCount from './CharCount';
import LimitNote from './LimitNote';
import ErrorBanner from './ErrorBanner';
import { useToast } from './Toast';

export const EMPTY_TIER = {
  title: '', description: '', mediumSummary: '', price: '', turnaround: 14, interval: 4, revisions: 2,
};

export function draftFromTier(t) {
  return {
    title: t.title,
    description: t.description,
    mediumSummary: t.mediumSummary,
    price: (t.basePriceCents / 100).toFixed(2),
    turnaround: t.estimatedTurnaroundDays,
    interval: t.updateIntervalDays,
    revisions: Math.max(1, t.maxRevisions), // every tier includes at least one revision
  };
}

const toCents = (price) => Math.round(Number(price) * 100);

export function tierPayload(d) {
  return {
    title: d.title.trim(),
    description: d.description.trim(),
    mediumSummary: d.mediumSummary.trim(),
    basePriceCents: toCents(d.price),
    estimatedTurnaroundDays: Number(d.turnaround),
    updateIntervalDays: Number(d.interval),
    maxRevisions: Number(d.revisions),
  };
}

/** Why a tier can't be saved yet ('' when it can). */
export function tierProblem(draft) {
  if (!(Number(draft.revisions) >= 1)) return 'Every tier includes at least 1 revision.';
  return overLimitMessage('“What’s included”', draft.description, LIMITS.tierDescription);
}

export function TierFields({ draft, onChange, idPrefix }) {
  const bind = (name) => ({
    id: `${idPrefix}-${name}`,
    value: draft[name],
    onChange: (e) => onChange({ ...draft, [name]: e.target.value }),
  });
  const cents = toCents(draft.price);
  return (
    <div className="stack">
      <div className="grid-2">
        <div className="field">
          <label htmlFor={`${idPrefix}-title`}>What are you offering?</label>
          <input className="input" required minLength={2} maxLength={120} placeholder="Chibi full body" {...bind('title')} />
          <LimitNote htmlFor={`${idPrefix}-title`} />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-mediumSummary`}>Medium and format</label>
          <input className="input" required minLength={2} maxLength={255} placeholder="Digital painting, PNG" {...bind('mediumSummary')} />
          <LimitNote htmlFor={`${idPrefix}-mediumSummary`} />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${idPrefix}-description`}>What&apos;s included</label>
        <textarea
          className="textarea fixed rows-6"
          rows={6}
          required
          maxLength={LIMITS.tierDescription}
          aria-describedby={`${idPrefix}-description-count`}
          {...bind('description')}
          onChange={(e) => onChange({ ...draft, description: clampText(draft.description, e.target.value, LIMITS.tierDescription) })}
        />
        <div className="field-foot">
          <CharCount id={`${idPrefix}-description-count`} fieldId={`${idPrefix}-description`} count={draft.description.length} max={LIMITS.tierDescription} />
        </div>
      </div>
      <div className="grid-4 compact">
        <div className="field">
          <label htmlFor={`${idPrefix}-price`}>Price in dollars</label>
          <input className="input" type="number" required min="1" max="1000000" step="0.01" {...bind('price')} />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-turnaround`}>Days to finish</label>
          <input className="input" type="number" required min="1" max="365" {...bind('turnaround')} />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-interval`}>Days between updates</label>
          <input className="input" type="number" required min="1" max={Math.min(90, Number(draft.turnaround) || 90)} {...bind('interval')} />
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-revisions`}>Revisions</label>
          <input className="input" type="number" required min="1" max="20" aria-describedby={`${idPrefix}-revisions-hint`} {...bind('revisions')} />
          <span id={`${idPrefix}-revisions-hint`} className="caption">At least 1, up to 20.</span>
        </div>
      </div>
      {cents >= 100 && (
        <p className="caption">
          Buyers pay {formatCents(Math.floor(cents / 2))} to start and{' '}
          {formatCents(cents - Math.floor(cents / 2))} when it is finished.
        </p>
      )}
    </div>
  );
}

/** The owner's list of tiers: add, edit, pause. Existing orders keep their original terms. */
export function TierManager({ userId }) {
  const [tiers, setTiers] = useState(null);
  const [editing, setEditing] = useState(null); // null | { id: string|null, draft }
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(null); // shown inline: it is the section's content
  const toast = useToast();

  const load = useCallback(async () => {
    try {
      const res = await artistsApi.listTiers(userId, { includeInactive: true });
      setTiers(res.items);
      setLoadError(null);
    } catch (err) {
      setLoadError(err);
    }
  }, [userId]);

  useEffect(() => {
    load();
  }, [load]);

  async function run(action, message) {
    setBusy(true);
    try {
      await action();
      forgetArtist(userId);
      await load();
      setEditing(null);
      toast.success(message);
    } catch (err) {
      toast.error(err, { title: 'Your tier wasn’t saved' });
    } finally {
      setBusy(false);
    }
  }

  function save(e) {
    e.preventDefault();
    const problem = tierProblem(editing.draft);
    if (problem) {
      toast.error(problem, { title: 'Your tier wasn’t saved' });
      return;
    }
    const payload = tierPayload(editing.draft);
    run(() => (editing.id
      ? tiersApi.update(editing.id, payload)
      : tiersApi.create({ ...payload, isActive: true })), editing.id ? 'Tier saved.' : 'New tier published.');
  }

  return (
    <div className="stack">
      <ErrorBanner error={loadError} />
      {!tiers && !loadError && <p className="caption">Loading tiers…</p>}
      {tiers?.length === 0 && <div className="empty-note">No tiers yet. Add one so people can commission you.</div>}
      <div className="grid-2">
        {(tiers || []).map((t) => (
          <article key={t.id} className="surface-panel">
            <div className="row-between">
              <h3 className="h3-subheading">{t.title}</h3>
              <span className={`chip ${t.isActive ? 'chip-success' : 'chip-gold'}`}>{t.isActive ? 'Live' : 'Paused'}</span>
            </div>
            <p className="caption">
              {formatCents(t.basePriceCents)}, about {t.estimatedTurnaroundDays} days, {t.maxRevisions} revisions
            </p>
            <div className="row">
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setEditing({ id: t.id, draft: draftFromTier(t) })}>
                Edit
              </button>
              <button type="button" className="btn btn-tertiary btn-sm" disabled={busy} onClick={() => run(() => tiersApi.update(t.id, { isActive: !t.isActive }), t.isActive ? `Paused “${t.title}”.` : `“${t.title}” is open again.`)}>
                {t.isActive ? 'Pause' : 'Make live'}
              </button>
            </div>
          </article>
        ))}
      </div>
      {editing ? (
        <form className="surface-panel selected" onSubmit={save}>
          <h3 className="h3-subheading">{editing.id ? 'Edit tier' : 'New tier'}</h3>
          <TierFields idPrefix="tier" draft={editing.draft} onChange={(draft) => setEditing({ ...editing, draft })} />
          {editing.id && <p className="caption">Changes apply to new orders only.</p>}
          <div className="row">
            <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save tier'}</button>
            <button type="button" className="btn btn-tertiary" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </form>
      ) : (
        <div>
          <button type="button" className="btn btn-secondary" onClick={() => setEditing({ id: null, draft: EMPTY_TIER })}>
            Add a tier
          </button>
        </div>
      )}
    </div>
  );
}
