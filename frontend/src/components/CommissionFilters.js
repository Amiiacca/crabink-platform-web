import React, { useEffect, useRef, useState } from 'react';
import { SORTS, activeFilterCount, checkPrice } from '../lib/browse';
import { usePresence } from '../lib/usePresence';
import { CATEGORIES } from '../lib/marketplace';
import LimitNote from './LimitNote';

const money = (text) => `$${Number(text).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

export function priceText(min, max) {
  if (min && max) return `${money(min)} – ${money(max)}`;
  if (min) return `${money(min)} and up`;
  return `Up to ${money(max)}`;
}

export function SortControl({ value, onChange, onShuffle }) {
  return (
    <div className="sort-control">
      <label htmlFor="sort-by">Sort by</label>
      <select id="sort-by" className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        {SORTS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
      </select>
      {value === 'random' && (
        <button type="button" className="btn btn-tertiary btn-sm" onClick={onShuffle}>Shuffle</button>
      )}
    </div>
  );
}

function Switch({ id, checked, onChange, label, hint }) {
  return (
    <label className="switch-row" htmlFor={id}>
      <span>
        <strong>{label}</strong>
        {hint && <span className="caption">{hint}</span>}
      </span>
      <span className="switch">
        <input id={id} type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span className="switch-track" aria-hidden="true" />
      </span>
    </label>
  );
}

/** The panel edits a draft; nothing changes until "Show results". */
function FilterPanel({ applied, onApply, onReset, onClose, buttonRef, closing = false }) {
  const [draft, setDraft] = useState({
    categoryId: applied.categoryId, min: applied.min, max: applied.max, open: applied.open, sensitive: applied.sensitive,
  });
  const panelRef = useRef(null);
  const check = checkPrice(draft.min, draft.max);
  const set = (patch) => setDraft((d) => ({ ...d, ...patch }));

  useEffect(() => {
    // Focus without jumping, then bring the whole panel (buttons included) into view.
    panelRef.current?.querySelector('select, input')?.focus({ preventScroll: true });
    panelRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    const onPointer = (e) => {
      if (!panelRef.current?.contains(e.target) && !buttonRef.current?.contains(e.target)) onClose(false);
    };
    document.addEventListener('mousedown', onPointer);
    return () => document.removeEventListener('mousedown', onPointer);
  }, [onClose, buttonRef]);

  return (
    <form
      ref={panelRef}
      className={`filter-panel ${closing ? 'is-closing' : ''}`.trim()}
      aria-hidden={closing || undefined}
      inert={closing || undefined}
      role="dialog"
      aria-label="Filters"
      // Measured again once the open animation settles, so nothing ends up cut off.
      onAnimationEnd={() => !closing && panelRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose(true);
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!check.error) onApply({ ...draft, min: draft.min.trim(), max: draft.max.trim() });
      }}
      noValidate
    >
      <div className="filter-panel-head">
        <strong>Filters</strong>
        <button type="button" className="toast-close" aria-label="Close filters" onClick={() => onClose(true)}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>

      <div className="field">
        <label htmlFor="filter-category">Category / style</label>
        <select id="filter-category" className="select" value={draft.categoryId} onChange={(e) => set({ categoryId: e.target.value })}>
          <option value="">All styles</option>
          {CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
        </select>
      </div>

      <fieldset className="price-fields">
        <legend>Price range</legend>
        <div className="price-row">
          <div className="money-input">
            <label className="caption" htmlFor="filter-min">Min price</label>
            <span className="money-box">
              <span aria-hidden="true">$</span>
              <input
                id="filter-min"
                inputMode="decimal"
                autoComplete="off"
                placeholder="Any"
                maxLength={10}
                value={draft.min}
                aria-invalid={check.error ? 'true' : undefined}
                aria-describedby={check.error ? 'filter-price-error' : 'filter-price-hint'}
                onChange={(e) => set({ min: e.target.value })}
              />
            </span>
            <LimitNote htmlFor="filter-min" />
          </div>
          <span className="price-dash" aria-hidden="true">–</span>
          <div className="money-input">
            <label className="caption" htmlFor="filter-max">Max price</label>
            <span className="money-box">
              <span aria-hidden="true">$</span>
              <input
                id="filter-max"
                inputMode="decimal"
                autoComplete="off"
                placeholder="Any"
                maxLength={10}
                value={draft.max}
                aria-invalid={check.error ? 'true' : undefined}
                aria-describedby={check.error ? 'filter-price-error' : 'filter-price-hint'}
                onChange={(e) => set({ max: e.target.value })}
              />
            </span>
            <LimitNote htmlFor="filter-max" />
          </div>
        </div>
        {check.error
          ? <span id="filter-price-error" className="field-error" role="alert">{check.error}</span>
          : <span id="filter-price-hint" className="caption">Tiers priced in this range, and artists with at least one tier in it.</span>}
      </fieldset>

      <Switch
        id="filter-open"
        checked={draft.open}
        onChange={(open) => set({ open })}
        label="Open now"
        hint="Only artists accepting commissions."
      />
      <Switch
        id="filter-sensitive"
        checked={draft.sensitive}
        onChange={(sensitive) => set({ sensitive })}
        label="Show sensitive content"
        hint="Mature portfolio pieces are listed, still covered until you choose to view each one."
      />

      <div className="filter-panel-foot">
        <button type="button" className="btn btn-tertiary btn-sm" onClick={onReset}>Reset all</button>
        <button type="submit" className="btn btn-primary btn-sm" disabled={Boolean(check.error)}>Show results</button>
      </div>
    </form>
  );
}

export function FilterControl({ applied, onApply, onReset }) {
  const [open, setOpen] = useState(false);
  // Each opening starts a fresh panel (its draft comes from the applied filters),
  // even if the previous one is still fading out.
  const [opened, setOpened] = useState(0);
  const { mounted, closing } = usePresence(open);
  const buttonRef = useRef(null);
  const count = activeFilterCount(applied);
  const close = React.useCallback((returnFocus) => {
    setOpen(false);
    // Back to the Filter button without scrolling the page (it was just used).
    if (returnFocus) buttonRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div className="filter-control">
      <button
        ref={buttonRef}
        type="button"
        className={`btn btn-secondary btn-sm filter-button ${count ? 'has-filters' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (!open) setOpened((n) => n + 1);
          setOpen((v) => !v);
        }}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
          <path d="M4 6h16M7 12h10M10 18h4" />
        </svg>
        Filter
        {count > 0 && <span className="filter-count" aria-label={`${count} applied`}>{count}</span>}
      </button>
      {count > 0 && (
        <button type="button" className="btn btn-tertiary btn-sm" onClick={onReset}>Reset</button>
      )}
      {mounted && (
        <FilterPanel
          key={opened}
          closing={closing}
          applied={applied}
          buttonRef={buttonRef}
          onClose={close}
          onApply={(next) => {
            onApply(next);
            close(true);
          }}
          onReset={() => {
            onReset();
            close(true);
          }}
        />
      )}
    </div>
  );
}

/** One removable chip per applied filter (and the search text). */
export function AppliedChips({ applied, onRemove }) {
  const chips = [];
  if (applied.q) chips.push({ key: 'q', label: `“${applied.q}”`, patch: { q: '' } });
  if (applied.category) chips.push({ key: 'category', label: applied.category.label, patch: { categoryId: '' } });
  if ((applied.min || applied.max) && !applied.price.error) {
    chips.push({ key: 'price', label: priceText(applied.min, applied.max), patch: { min: '', max: '' } });
  }
  if (applied.open) chips.push({ key: 'open', label: 'Open now', patch: { open: false } });
  if (applied.sensitive) chips.push({ key: 'sensitive', label: 'Sensitive content shown', patch: { sensitive: false } });
  if (chips.length === 0) return null;
  return (
    <ul className="applied-chips" aria-label="Applied filters">
      {chips.map((c) => (
        <li key={c.key}>
          <button type="button" className="applied-chip" onClick={() => onRemove(c.patch)} aria-label={`Remove ${c.label}`}>
            {c.label}
            <span aria-hidden="true">×</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
