import React, { useEffect, useRef, useState } from 'react';
import { formatCents, paymentMethodsApi, walletApi } from '../api/client';
import {
  BRAND_LABELS,
  TEST_CARD,
  cardInputMaxLength,
  cardNumberStatus,
  cvvLength,
  detectBrand,
  digitsOnly,
  formatCardNumber,
  formatExpiry,
  isSavedCardExpired,
  makePaymentReference,
  savedCardLabel,
  toTopUpCard,
  validateCard,
} from '../lib/card';
import { useToast } from './Toast';

// Matches docs/openapi.json TopUpRequest (also returned by GET /api/wallet).
export const TOP_UP_PRESETS_CENTS = [1000, 2000, 5000];
export const MIN_TOP_UP_CENTS = 100;
export const MAX_TOP_UP_CENTS = 100000;

const EMPTY_CARD = { name: '', number: '', expiry: '', cvv: '' };
const NEW_CARD = 'new';
const CARD_TYPES = [['credit', 'Credit'], ['debit', 'Debit']];

/**
 * "12", "12.5", "$12.50" -> 1250 cents. Returns null for anything that is not a
 * plain dollar amount with at most two decimals.
 */
export function dollarsToCents(text) {
  const v = String(text ?? '').trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(v)) return null;
  const [whole, frac = ''] = v.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

/** Why a custom amount can't be added, or '' when it can. */
export function topUpProblem(cents, { min = MIN_TOP_UP_CENTS, max = MAX_TOP_UP_CENTS } = {}) {
  if (cents === null) return 'Enter a dollar amount, like 15 or 15.50.';
  if (cents < min) return `The smallest top-up is ${formatCents(min)}.`;
  if (cents > max) return `You can add up to ${formatCents(max)} at a time.`;
  return '';
}

/**
 * Add funds, paid by card. Pick an amount ($10, $20, $50, a custom amount, or,
 * with `neededCents`, exactly what is missing), then a saved card or a demo card
 * typed in here, then confirm. The card number and CVV are checked here (Luhn,
 * expiry, length) and never leave this component: the API gets the saved card's
 * id, or only the new card's brand, type, last 4 digits and expiry.
 *
 * Not a <form>: this panel also sits inside the checkout form, so Enter in any
 * of its fields confirms the top-up instead of submitting the checkout.
 *
 * @param {{ idPrefix: string, neededCents?: number, onAdded: (wallet) => void, disabled?: boolean,
 *           limits?: object, savedCards?: object[]|null }} props
 *   `savedCards`: the caller's already-loaded saved cards (null while loading);
 *   leave it out and the panel loads them itself.
 */
export default function AddFunds({ idPrefix, neededCents = 0, onAdded, disabled = false, limits = {}, savedCards }) {
  const [preset, setPreset] = useState(null); // cents picked with a button
  const [custom, setCustom] = useState('');
  const [error, setError] = useState('');
  const [ownCards, setOwnCards] = useState(null);
  const [payWith, setPayWith] = useState(null); // null: the default (newest usable saved card)
  const [cardType, setCardType] = useState('credit');
  const [card, setCard] = useState(EMPTY_CARD);
  const [cardErrors, setCardErrors] = useState({});
  const [adding, setAdding] = useState(false);
  const rootRef = useRef(null);
  const toast = useToast();
  const min = limits.minTopUpCents ?? MIN_TOP_UP_CENTS;
  const max = limits.maxTopUpCents ?? MAX_TOP_UP_CENTS;
  const busy = adding || disabled;
  // What is missing, rounded up to the $1 minimum.
  const needed = neededCents > 0 ? Math.min(max, Math.max(min, neededCents)) : 0;

  const loadsOwnCards = savedCards === undefined;
  useEffect(() => {
    if (!loadsOwnCards) return undefined;
    let alive = true;
    paymentMethodsApi.list()
      .then((res) => alive && setOwnCards(Array.isArray(res?.data) ? res.data : []))
      .catch(() => alive && setOwnCards([])); // saved cards are optional: a new card still works
    return () => { alive = false; };
  }, [loadsOwnCards]);

  const cards = loadsOwnCards ? ownCards : savedCards;
  const usable = (cards || []).filter((m) => !isSavedCardExpired(m));
  // A removed or expired choice falls back to the default.
  const chosenSaved = usable.find((m) => m.id === (payWith ?? usable[0]?.id)) || null;
  const usingNew = payWith === NEW_CARD || !chosenSaved;

  const customCents = custom.trim() ? dollarsToCents(custom) : null;
  const amount = custom.trim() ? customCents : preset;

  const pickPreset = (cents) => {
    setPreset(cents);
    setCustom('');
    setError('');
  };

  const setField = (field, format = (v) => v) => (e) => {
    const value = format(e.target.value);
    setCard((c) => ({ ...c, [field]: value }));
    if (cardErrors[field]) setCardErrors(({ [field]: _gone, ...rest }) => rest);
  };

  function fillTestCard() {
    const year = String((new Date().getFullYear() + 3) % 100).padStart(2, '0');
    setCard((c) => ({ name: c.name.trim() ? c.name : 'Sandy Shores', number: TEST_CARD.number, expiry: `12/${year}`, cvv: TEST_CARD.cvv }));
    setCardErrors({});
  }

  const focusFirst = (selector) => requestAnimationFrame(() => rootRef.current?.querySelector(selector)?.focus());

  async function confirm() {
    if (busy) return;
    if (custom.trim()) {
      const problem = topUpProblem(customCents, { min, max });
      setError(problem);
      if (problem) {
        focusFirst(`#${idPrefix}-custom`);
        return;
      }
    } else if (amount === null) {
      setError('Pick an amount to add first.');
      return;
    }

    let payment;
    let paidWith;
    if (usingNew) {
      const problems = validateCard(card);
      setCardErrors(problems);
      if (Object.keys(problems).length > 0) {
        focusFirst('.add-funds-card [aria-invalid="true"]');
        return;
      }
      payment = { newCard: toTopUpCard(card, cardType) };
      const digits = digitsOnly(card.number);
      paidWith = `${BRAND_LABELS[detectBrand(digits)] || 'Card'} •••• ${digits.slice(-4)}`;
    } else {
      payment = { savedPaymentMethodId: chosenSaved.id };
      paidWith = savedCardLabel(chosenSaved);
    }

    setAdding(true);
    try {
      // Only the amount, a reference and the card's id or metadata go to the API.
      const res = await walletApi.topUp({ amountCents: amount, paymentReference: makePaymentReference('topup'), ...payment });
      toast.success(
        `${formatCents(amount)} was added with your ${paidWith}. Your balance is now ${formatCents(res.wallet.balanceCents)}.`,
        { title: 'Funds added' },
      );
      setPreset(null);
      setCustom('');
      setError('');
      setCard(EMPTY_CARD);
      setCardErrors({});
      setAdding(false);
      onAdded(res.wallet);
    } catch (err) {
      toast.error(err, { title: 'Couldn’t add funds' });
      setAdding(false);
    }
  }

  function onKeyDown(e) {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
      e.preventDefault(); // inside checkout, Enter would otherwise submit the payment form
      confirm();
    }
  }

  const id = (name) => `${idPrefix}-${name}`;
  const errorId = id('custom-error');
  const status = cardNumberStatus(card.number);
  const need = cvvLength(card.number);
  const cardField = (key, label, props, format, after) => {
    const fieldId = id(`card-${key}`);
    const problem = cardErrors[key];
    const invalid = Boolean(problem) || (key === 'number' && status.state === 'invalid');
    return (
      <div className="field">
        <label htmlFor={fieldId}>{label}</label>
        <input
          id={fieldId}
          className="input"
          value={card[key]}
          onChange={setField(key, format)}
          // Discourage browsers from offering to save or fill real card details.
          autoComplete="off"
          spellCheck={false}
          aria-invalid={invalid ? 'true' : undefined}
          aria-describedby={problem ? `${fieldId}-error` : undefined}
          disabled={busy}
          {...props}
        />
        {problem && <span id={`${fieldId}-error`} className="field-error">{problem}</span>}
        {after}
      </div>
    );
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Enter handling for the fields inside
    <div className="add-funds" ref={rootRef} onKeyDown={onKeyDown}>
      <div className="add-funds-step">
        <span className="add-funds-step-title" id={id('amount-title')}>1. Amount</span>
        {needed > 0 && (
          <button
            type="button"
            className={`btn btn-sm ${preset === needed && !custom.trim() ? 'btn-primary' : 'btn-secondary'}`}
            aria-pressed={preset === needed && !custom.trim()}
            onClick={() => pickPreset(needed)}
            disabled={busy}
          >
            {`Add ${formatCents(needed)} needed`}
          </button>
        )}
        <div className="add-funds-presets" role="group" aria-label="Quick top-up amounts">
          {TOP_UP_PRESETS_CENTS.map((cents) => {
            const on = preset === cents && !custom.trim();
            return (
              <button
                key={cents}
                type="button"
                className={`btn btn-sm ${on ? 'btn-primary' : 'btn-secondary'}`}
                aria-pressed={on}
                onClick={() => pickPreset(cents)}
                disabled={busy}
              >
                {`+ ${formatCents(cents).replace('.00', '')}`}
              </button>
            );
          })}
        </div>
        <div className="add-funds-custom">
          <label htmlFor={id('custom')}>Custom amount</label>
          <div className="row">
            <span className="add-funds-currency" aria-hidden="true">$</span>
            <input
              id={id('custom')}
              className="input"
              inputMode="decimal"
              placeholder="25.00"
              maxLength={10}
              value={custom}
              onChange={(e) => { setCustom(e.target.value); setPreset(null); if (error) setError(''); }}
              aria-invalid={error && custom.trim() ? 'true' : undefined}
              aria-describedby={error ? errorId : undefined}
              disabled={busy}
            />
          </div>
        </div>
        {error && <span id={errorId} className="field-error" role="alert">{error}</span>}
      </div>

      <fieldset className="add-funds-step saved-cards" disabled={busy}>
        <legend className="add-funds-step-title">2. Pay with</legend>
        {cards === null && <p className="caption" role="status">Loading your saved cards…</p>}
        {usable.map((m) => (
          <label key={m.id} className={`saved-card saved-card-main ${!usingNew && chosenSaved.id === m.id ? 'selected' : ''}`.trim()}>
            <input
              type="radio"
              name={id('pay-with')}
              value={m.id}
              checked={!usingNew && chosenSaved.id === m.id}
              onChange={() => { setPayWith(m.id); setCardErrors({}); }}
            />
            <span className="card-glyph" aria-hidden="true" />
            <span className="saved-card-text">
              <strong className="mono">{savedCardLabel(m)}</strong>
              <span className="caption">
                {m.cardType === 'DEBIT' ? 'Debit' : 'Credit'} · Expires {String(m.expMonth).padStart(2, '0')}/{String(m.expYear).slice(-2)}
              </span>
            </span>
          </label>
        ))}
        {cards !== null && (
          <label className={`saved-card saved-card-new ${usingNew ? 'selected' : ''}`.trim()}>
            <input type="radio" name={id('pay-with')} value={NEW_CARD} checked={usingNew} onChange={() => setPayWith(NEW_CARD)} />
            <span className="saved-card-plus" aria-hidden="true">+</span>
            <span>{usable.length > 0 ? 'Use a new card' : 'A credit or debit card'}</span>
          </label>
        )}
      </fieldset>

      {cards !== null && usingNew && (
        <div className="add-funds-card">
          <div className="segmented" role="radiogroup" aria-label="Card type">
            {CARD_TYPES.map(([value, label]) => (
              <label key={value} className={cardType === value ? 'selected' : undefined}>
                <input type="radio" name={id('card-type')} value={value} checked={cardType === value} onChange={() => setCardType(value)} disabled={busy} />
                {label}
              </label>
            ))}
          </div>
          {cardField('name', 'Cardholder name', { maxLength: 80, placeholder: 'Name on card' })}
          {cardField(
            'number',
            'Card number',
            { inputMode: 'numeric', maxLength: cardInputMaxLength(card.number), placeholder: '•••• •••• •••• ••••', className: 'input mono' },
            formatCardNumber,
            !cardErrors.number && (
              <span className={`card-status ${status.state}`} aria-live="polite">{status.message}</span>
            ),
          )}
          <div className="grid-2 checkout-pair">
            {cardField('expiry', 'Expiration date (MM/YY)', { inputMode: 'numeric', maxLength: 5, placeholder: 'MM/YY' }, formatExpiry)}
            {/* No length warning here: reaching 3 (or 4) digits is the goal, not a limit to warn about. */}
            {cardField(
              'cvv',
              need === 4 ? 'CVV (4 digits)' : 'CVV',
              { inputMode: 'numeric', maxLength: need, placeholder: '•'.repeat(need), type: 'password' },
              (v) => v.replace(/\D/g, '').slice(0, need),
            )}
          </div>
          <div>
            <button type="button" className="btn btn-tertiary btn-sm" onClick={fillTestCard} disabled={busy}>Use the test card</button>
          </div>
        </div>
      )}

      <button type="button" className="btn btn-primary" onClick={confirm} disabled={busy}>
        {adding ? 'Adding…' : amount ? `Add ${formatCents(amount)}` : 'Add funds'}
      </button>
      <p className="caption">
        Demo top-up: no real money moves and nothing is charged. Please don&apos;t enter a real card; try {TEST_CARD.number}.
        Only the card&apos;s brand, type, last 4 digits and expiry reach CrabInk.
      </p>
    </div>
  );
}
