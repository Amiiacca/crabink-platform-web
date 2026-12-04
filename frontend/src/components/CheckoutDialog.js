import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatCents, ordersApi, paymentMethodsApi, walletApi } from '../api/client';
import {
  BRAND_LABELS,
  TEST_CARD,
  cardInputMaxLength,
  cardNumberStatus,
  cvvLength,
  formatCardNumber,
  formatExpiry,
  isSavedCardExpired,
  makeIdempotencyKey,
  makePaymentReference,
  savedCardLabel,
  toSavedCardPayload,
  validateCard,
} from '../lib/card';
import { Crab } from './Art';
import AddFunds from './AddFunds';
import LimitNote from './LimitNote';
import { useToast } from './Toast';

const MILESTONES = {
  deposit: {
    title: '50% Initial Deposit',
    blurb: 'Lets the artist start on your sketch.',
    amount: (order) => order.depositAmountCents,
    pay: (id, body) => ordersApi.payDeposit(id, body),
  },
  final: {
    title: '50% Final Balance',
    blurb: 'Unlocks your finished, unwatermarked file.',
    amount: (order) => order.finalAmountCents,
    pay: (id, body) => ordersApi.payFinal(id, body),
  },
};

const METHODS = [
  { id: 'credit', label: 'Credit card' },
  { id: 'debit', label: 'Debit card' },
  { id: 'funds', label: 'Use account funds' },
];

const EMPTY_CARD = { name: '', number: '', expiry: '', cvv: '' };
const NEW_CARD = 'new';

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]';

const expiryText = (m) => `${String(m.expMonth).padStart(2, '0')}/${String(m.expYear).slice(-2)}`;

/**
 * Simulated checkout. The card number and CVV only live in this component's
 * state: they are never sent to the API or stored. Payment calls the existing
 * endpoint with a generated reference (plus the id of a saved card, if one is
 * used); "Save this card" stores only its brand, type, last four digits, expiry
 * and the name on it. "Use account funds" pays from the buyer's CrabInk balance
 * (paymentSource ACCOUNT_FUNDS); when it is too low, the dialog offers to add
 * what is missing right there.
 */
export default function CheckoutDialog({ order, milestone, artistName, tierTitle, returnFocusTo, onClose, onPaid }) {
  const info = MILESTONES[milestone];
  const amount = info.amount(order);
  const [method, setMethod] = useState('credit');
  const [card, setCard] = useState(EMPTY_CARD);
  const [fieldErrors, setFieldErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(null); // null while loading
  const [payWith, setPayWith] = useState(NEW_CARD);
  const [saveCard, setSaveCard] = useState(false);
  const [removingId, setRemovingId] = useState(null);
  const [wallet, setWallet] = useState(null); // null while loading or unavailable
  const [walletFailed, setWalletFailed] = useState(false);
  const toast = useToast();
  const [idempotencyKey] = useState(() => makeIdempotencyKey(order.id, milestone));
  const dialogRef = useRef(null);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const touchedRef = useRef(false);

  // Focus moves into the dialog, the page behind stops scrolling, and focus
  // returns to whatever opened the dialog when it closes.
  const returnRef = useRef(returnFocusTo);
  useEffect(() => {
    // Safari does not focus a button on click, so prefer the element we were given.
    const opener = returnRef.current || document.activeElement;
    const { overflow } = document.body.style;
    document.body.style.overflow = 'hidden';
    dialogRef.current?.querySelector('#checkout-name')?.focus();
    return () => {
      document.body.style.overflow = overflow;
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, []);

  // Saved cards: preselect the newest usable one, unless the buyer already
  // started typing a new card.
  useEffect(() => {
    let alive = true;
    paymentMethodsApi.list()
      .then((res) => {
        if (!alive) return;
        const list = Array.isArray(res?.data) ? res.data : [];
        setSaved(list);
        const usable = list.find((m) => !isSavedCardExpired(m));
        if (usable && !touchedRef.current) {
          setPayWith(usable.id);
          requestAnimationFrame(() => {
            // The name field just went away with the new-card form: keep focus in the dialog.
            const active = document.activeElement;
            if (!active || active === document.body || dialogRef.current?.contains(active)) {
              dialogRef.current?.querySelector('input[name="pay-with"]:checked')?.focus();
            }
          });
        }
      })
      .catch(() => alive && setSaved([])); // saved cards are optional: fall back to a new card
    return () => { alive = false; };
  }, []);

  const loadWallet = () => walletApi.get()
    .then((w) => { setWallet(w); setWalletFailed(false); return w; })
    .catch(() => { setWalletFailed(true); return null; });
  useEffect(() => { loadWallet(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function close() {
    if (!busyRef.current) onClose();
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      e.preventDefault(); // tells the order drawer underneath not to close too
      close();
    } else if (e.key === 'Tab') {
      const items = [...dialogRef.current.querySelectorAll(FOCUSABLE)];
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  const set = (field, format = (v) => v) => (e) => {
    touchedRef.current = true;
    const value = format(e.target.value);
    setCard((c) => ({ ...c, [field]: value }));
    if (fieldErrors[field]) setFieldErrors(({ [field]: _gone, ...rest }) => rest);
  };

  function fillTestCard() {
    touchedRef.current = true;
    const year = String((new Date().getFullYear() + 3) % 100).padStart(2, '0');
    setCard((c) => ({ name: c.name.trim() ? c.name : 'Sandy Shores', number: TEST_CARD.number, expiry: `12/${year}`, cvv: TEST_CARD.cvv }));
    setFieldErrors({});
  }

  function choose(id) {
    setPayWith(id);
    setFieldErrors({});
  }

  async function removeCard(m) {
    setRemovingId(m.id);
    try {
      await paymentMethodsApi.remove(m.id);
      const next = (saved || []).filter((x) => x.id !== m.id);
      setSaved(next);
      if (payWith === m.id) setPayWith(next.find((x) => !isSavedCardExpired(x))?.id ?? NEW_CARD);
      toast.success(`${savedCardLabel(m)} was removed from your saved cards.`, { title: 'Card removed' });
      dialogRef.current?.querySelector('input[name="pay-with"]:checked, #checkout-name')?.focus();
    } catch (err) {
      toast.error(err, { title: 'Couldn’t remove that card' });
    } finally {
      setRemovingId(null);
    }
  }

  // Saves the new card's metadata. Returns the saved card, or null when it was
  // not saved (the payment still goes ahead with the card as entered).
  async function saveNewCard() {
    try {
      const created = await paymentMethodsApi.save(toSavedCardPayload(card, method));
      setSaved((list) => [created, ...(list || [])]);
      toast.success(`${savedCardLabel(created)} is saved for next time. Only its last 4 digits and expiry are stored.`, { title: 'Card saved' });
      return created;
    } catch (err) {
      if (err?.status === 409) {
        toast.info('This card is already saved, or you have reached 10 saved cards.', { title: 'Card not saved' });
      } else {
        toast.error(err, { title: 'Couldn’t save this card' });
      }
      return null;
    }
  }

  const usingFunds = method === 'funds';
  const usingSaved = !usingFunds && payWith !== NEW_CARD;
  const savedChoice = usingSaved ? (saved || []).find((m) => m.id === payWith) : null;
  const balance = wallet?.balanceCents ?? 0;
  const shortBy = usingFunds && wallet ? Math.max(0, amount - balance) : 0;
  const fundsReady = usingFunds && wallet !== null && shortBy === 0;

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    if (usingFunds) {
      if (!fundsReady) return; // the "Not enough funds" prompt is already showing
      setBusy(true);
      try {
        await info.pay(order.id, {
          paymentReference: makePaymentReference(milestone),
          idempotencyKey,
          paymentSource: 'ACCOUNT_FUNDS',
        });
        onPaid(milestone, amount);
      } catch (err) {
        if (err?.code === 'INSUFFICIENT_FUNDS') {
          await loadWallet(); // shows the top-up prompt with the right amount
          toast.info(err.message, { title: 'Not enough funds' });
        } else {
          toast.error(err, { title: 'Payment didn’t go through' });
        }
        setBusy(false);
      }
      return;
    }
    if (!usingSaved) {
      const problems = validateCard(card);
      setFieldErrors(problems);
      if (Object.keys(problems).length > 0) {
        dialogRef.current?.querySelector('[aria-invalid="true"]')?.focus();
        return;
      }
    }
    setBusy(true);
    try {
      let savedId = savedChoice?.id;
      if (!usingSaved && saveCard) savedId = (await saveNewCard())?.id;
      // Only a reference (and a saved card's id) goes to the API; the card number and CVV stay here.
      await info.pay(order.id, {
        paymentReference: makePaymentReference(milestone),
        idempotencyKey,
        ...(savedId ? { savedPaymentMethodId: savedId } : {}),
      });
      setCard(EMPTY_CARD);
      onPaid(milestone, amount);
    } catch (err) {
      toast.error(err, { title: 'Payment didn’t go through' });
      setBusy(false);
    }
  }

  const field = (id, label, key, props, format, extra = {}) => {
    const errorId = `checkout-${id}-error`;
    const invalid = Boolean(fieldErrors[key]) || extra.invalid;
    return (
      <div className="field">
        <label htmlFor={`checkout-${id}`}>{label}</label>
        <input
          id={`checkout-${id}`}
          className="input"
          value={card[key]}
          onChange={set(key, format)}
          // Discourage browsers from offering to save or fill real card details.
          autoComplete="off"
          spellCheck={false}
          aria-invalid={invalid ? 'true' : undefined}
          aria-describedby={[fieldErrors[key] && errorId, extra.describedBy].filter(Boolean).join(' ') || undefined}
          disabled={busy}
          {...props}
        />
        {fieldErrors[key] && <span id={errorId} className="field-error">{fieldErrors[key]}</span>}
        {extra.after}
        {!extra.noLimitNote && <LimitNote htmlFor={`checkout-${id}`} />}
      </div>
    );
  };

  // Live Luhn feedback on the card number (submit still re-checks everything).
  const status = cardNumberStatus(card.number);
  const liveInvalid = !fieldErrors.number && status.state === 'invalid';
  const numberStatus = !fieldErrors.number && (
    <span
      id="checkout-number-status"
      className={`card-status ${status.state}`}
      aria-live="polite"
    >
      {status.message}
    </span>
  );
  const brandChip = status.state !== 'empty' && status.brand !== 'OTHER'
    ? <span className="chip chip-brand">{BRAND_LABELS[status.brand]}</span>
    : null;
  const need = cvvLength(card.number);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        ref={dialogRef}
        className="modal checkout"
        role="dialog"
        aria-modal="true"
        aria-labelledby="checkout-title"
        onKeyDown={onKeyDown}
      >
        <div className="row-between">
          <h2 id="checkout-title" className="h2-heading">Checkout</h2>
          <button type="button" className="btn btn-tertiary btn-sm" onClick={close} disabled={busy}>Close</button>
        </div>

        <div className="demo-note" role="note">
          <strong>Demo checkout.</strong> No real money moves and nothing is charged. Please don&apos;t enter a real card.
          Try the test card <span className="mono">4242 4242 4242 4242</span>.
        </div>

        <section className="checkout-summary" aria-label="Order summary">
          <div className="checkout-summary-art"><Crab size={44} /></div>
          <div className="stack tight">
            <strong>{tierTitle || 'Commission'}</strong>
            <span className="caption">{artistName ? `by ${artistName}` : 'Custom commission'}</span>
            <span className="chip chip-peach">{info.title}</span>
            <span className="caption">{info.blurb}</span>
          </div>
          <div className="checkout-amount">
            <span className="caption">Due now</span>
            <strong>{formatCents(amount)}</strong>
            <span className="caption">of {formatCents(order.agreedPriceCents)} total</span>
          </div>
        </section>

        <form className="stack" onSubmit={submit} noValidate aria-label="Payment details" aria-busy={saved === null ? 'true' : undefined}>
          <fieldset className="pay-methods" disabled={busy}>
            <legend>Payment method</legend>
            {METHODS.map((m) => (
              <label key={m.id} className={`pay-method ${method === m.id ? 'selected' : ''}`}>
                <input type="radio" name="pay-method" value={m.id} checked={method === m.id} onChange={() => { setMethod(m.id); setFieldErrors({}); }} />
                <span className={m.id === 'funds' ? 'funds-glyph' : 'card-glyph'} aria-hidden="true" />
                {m.label}
              </label>
            ))}
          </fieldset>

          {usingFunds && (
            <section className="funds-pay" aria-label="Account funds">
              <div className="row-between">
                <span>Account balance</span>
                <strong aria-live="polite">{wallet ? formatCents(balance) : (walletFailed ? 'Unavailable' : 'Loading…')}</strong>
              </div>
              {walletFailed && (
                <div className="alert alert-error" role="alert">
                  Your balance couldn’t load. <button type="button" className="link-button" onClick={loadWallet}>Try again</button>
                </div>
              )}
              {wallet && shortBy === 0 && (
                <p className="caption">{formatCents(amount)} comes out of your balance, leaving {formatCents(balance - amount)}. The artist is credited right away.</p>
              )}
              {wallet && shortBy > 0 && (
                <div className="funds-short" role="alert">
                  <strong className="funds-short-title">Not enough funds — want to add more?</strong>
                  <p>This payment is {formatCents(amount)} and your balance is {formatCents(balance)}. Add {formatCents(shortBy)} or more to pay with account funds.</p>
                </div>
              )}
              {wallet && wallet.canAddFunds && (shortBy > 0 ? (
                <AddFunds idPrefix="checkout-funds" neededCents={shortBy} limits={wallet} savedCards={saved} disabled={busy} onAdded={setWallet} />
              ) : (
                <details className="funds-more">
                  <summary>Add funds</summary>
                  <AddFunds idPrefix="checkout-funds" limits={wallet} savedCards={saved} disabled={busy} onAdded={setWallet} />
                </details>
              ))}
            </section>
          )}

          {!usingFunds && saved && saved.length > 0 && (
            <fieldset className="saved-cards" disabled={busy}>
              <legend>Pay with</legend>
              {saved.map((m) => {
                const expired = isSavedCardExpired(m);
                return (
                  <div key={m.id} className={`saved-card ${payWith === m.id ? 'selected' : ''} ${expired ? 'expired' : ''}`}>
                    <label className="saved-card-main">
                      <input
                        type="radio"
                        name="pay-with"
                        value={m.id}
                        checked={payWith === m.id}
                        disabled={expired}
                        onChange={() => choose(m.id)}
                      />
                      <span className="card-glyph" aria-hidden="true" />
                      <span className="saved-card-text">
                        <strong className="mono">{savedCardLabel(m)}</strong>
                        <span className="caption">
                          {m.cardType === 'DEBIT' ? 'Debit' : 'Credit'} · {expired ? 'Expired' : 'Expires'} {expiryText(m)} · {m.cardholderName}
                        </span>
                      </span>
                    </label>
                    <button
                      type="button"
                      className="saved-card-remove"
                      aria-label={`Remove ${savedCardLabel(m)}`}
                      title="Remove this card"
                      onClick={() => removeCard(m)}
                      disabled={removingId !== null}
                    >
                      <span aria-hidden="true">×</span>
                    </button>
                  </div>
                );
              })}
              <label className={`saved-card saved-card-new ${payWith === NEW_CARD ? 'selected' : ''}`}>
                <input type="radio" name="pay-with" value={NEW_CARD} checked={payWith === NEW_CARD} onChange={() => choose(NEW_CARD)} />
                <span className="saved-card-plus" aria-hidden="true">+</span>
                <span>Use a new card</span>
              </label>
            </fieldset>
          )}

          {!usingSaved && !usingFunds && (
            <>

              {field('name', 'Cardholder name', 'name', { maxLength: 80, placeholder: 'Name on card' })}
              {field(
                'number',
                'Card number',
                'number',
                { inputMode: 'numeric', maxLength: cardInputMaxLength(card.number), placeholder: '•••• •••• •••• ••••', className: 'input mono' },
                formatCardNumber,
                {
                  invalid: liveInvalid,
                  describedBy: numberStatus ? 'checkout-number-status' : undefined,
                  after: <div className="card-number-meta">{numberStatus}{brandChip}</div>,
                },
              )}
              <div className="grid-2 checkout-pair">
                {field('expiry', 'Expiration date (MM/YY)', 'expiry', { inputMode: 'numeric', maxLength: 5, placeholder: 'MM/YY' }, formatExpiry)}
                {field(
                  'cvv',
                  need === 4 ? 'CVV (4 digits)' : 'CVV',
                  'cvv',
                  { inputMode: 'numeric', maxLength: need, placeholder: '•'.repeat(need), type: 'password' },
                  (v) => v.replace(/\D/g, '').slice(0, need),
                  // Reaching 3 (or 4) digits is the goal, not a limit to warn about.
                  { noLimitNote: true },
                )}
              </div>
              <div className="row-between checkout-extras">
                <label className="check-label">
                  <input type="checkbox" checked={saveCard} onChange={(e) => setSaveCard(e.target.checked)} disabled={busy} />
                  Save this card for next time
                </label>
                <button type="button" className="btn btn-tertiary btn-sm" onClick={fillTestCard} disabled={busy}>Use the test card</button>
              </div>
              {saveCard && (
                <p className="caption saved-card-note">
                  Only the brand, card type, last 4 digits, expiry and name are saved. Never the full number or CVV.
                </p>
              )}
            </>
          )}

          <button className="btn btn-primary btn-block" type="submit" disabled={busy || (usingFunds && !fundsReady)}>
            {busy ? 'Processing…' : `Confirm & Pay ${formatCents(amount)}${usingFunds ? ' from balance' : ''}`}
          </button>
          <p className="caption center">
            {usingFunds
              ? 'Paying from your CrabInk balance. Only a payment reference is saved with your order.'
              : savedChoice
              ? `Paying with your saved ${savedCardLabel(savedChoice)}. Only a payment reference is saved with your order.`
              : `Paying with a demo ${method === 'credit' ? 'credit' : 'debit'} card. Only a payment reference is saved with your order.`}
          </p>
        </form>
      </div>
    </div>,
    document.body,
  );
}
