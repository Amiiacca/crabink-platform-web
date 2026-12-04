import React, { useCallback, useEffect, useState } from 'react';
import { formatCents, paymentMethodsApi, walletApi } from '../api/client';
import { isSavedCardExpired, savedCardLabel } from '../lib/card';
import { formatWhen } from '../lib/orders';
import AddFunds from './AddFunds';
import ErrorBanner from './ErrorBanner';
import { useToast } from './Toast';

const PAGE_SIZE = 20;
const STAGE_LABELS = { DEPOSIT: 'Deposit', FINAL: 'Final balance' };

/** One ledger entry as a sentence: what happened, for which piece, and with whom. */
export function describeTransaction(t) {
  const stage = STAGE_LABELS[t.stage] || '';
  const piece = t.pieceTitle ? `“${t.pieceTitle}”` : 'a commission';
  switch (t.kind) {
    case 'TOP_UP':
      return { title: 'Funds added', detail: 'Demo top-up' };
    case 'PAYOUT':
      return {
        title: `${stage} paid out`,
        detail: `${piece}${t.counterpartyName ? ` · from ${t.counterpartyName}` : ''}`,
      };
    case 'PAYMENT':
      return {
        title: `${stage} paid${t.method === 'ACCOUNT_FUNDS' ? ' with account funds' : ' by card'}`,
        detail: `${piece}${t.counterpartyName ? ` · to ${t.counterpartyName}` : ''}`,
      };
    case 'REFUND':
      // Crab Court refund. Buyer: method = where it went. Artist: method null = taken back.
      if (t.method === 'CARD') {
        return { title: `${stage} refunded to your card`, detail: `${piece} · Crab Court refund · not added to your balance` };
      }
      if (t.method === 'ACCOUNT_FUNDS') {
        return { title: `${stage} refunded to your CrabInk balance`, detail: `${piece} · Crab Court refund` };
      }
      return {
        title: `${stage} refunded to the commissioner`,
        detail: `${piece}${t.counterpartyName ? ` · to ${t.counterpartyName}` : ''} · Crab Court decision`,
      };
    default:
      return { title: t.kind, detail: '' };
  }
}

function signed(cents) {
  if (cents > 0) return `+${formatCents(cents)}`;
  if (cents < 0) return `−${formatCents(-cents)}`;
  return formatCents(0);
}

function Ledger({ items, emptyText, label }) {
  if (items.length === 0) return <div className="empty-note">{emptyText}</div>;
  return (
    <ol className="ledger" aria-label={label}>
      {items.map((t) => {
        const { title, detail } = describeTransaction(t);
        const change = t.balanceChangeCents;
        return (
          <li key={t.id} className="ledger-item">
            <div className="stack tight">
              <strong>{title}</strong>
              {detail && <span className="caption">{detail}</span>}
              <span className="caption">{formatWhen(t.createdAt)}</span>
            </div>
            <div className="ledger-amount">
              <strong className={change > 0 ? 'amount-in' : change < 0 ? 'amount-out' : ''}>{signed(change)}</strong>
              {change === 0 && <span className="caption">{formatCents(t.amountCents)} by card</span>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** The saved cards list; `cards` is loaded by FundsPanel and shared with Add funds. */
function SavedCards({ cards, setCards }) {
  const [removing, setRemoving] = useState(null);
  const toast = useToast();

  async function remove(card) {
    setRemoving(card.id);
    try {
      await paymentMethodsApi.remove(card.id);
      setCards((list) => list.filter((c) => c.id !== card.id));
      toast.success(`${savedCardLabel(card)} was removed.`, { title: 'Card removed' });
    } catch (err) {
      toast.error(err, { title: 'Couldn’t remove that card' });
    } finally {
      setRemoving(null);
    }
  }

  return (
    <section className="surface-panel" aria-labelledby="saved-cards-title">
      <h3 id="saved-cards-title" className="h3-subheading">Saved payment methods</h3>
      {cards === null && <p className="caption" role="status">Loading…</p>}
      {cards && cards.length === 0 && (
        <p className="caption">No saved cards. You can save one while paying for an order (only its last 4 digits and expiry are kept).</p>
      )}
      {cards && cards.length > 0 && (
        <ul className="saved-card-list">
          {cards.map((c) => (
            <li key={c.id} className="row-between">
              <span>
                <strong className="mono">{savedCardLabel(c)}</strong>
                <span className="caption"> · {c.cardType === 'DEBIT' ? 'Debit' : 'Credit'} · {isSavedCardExpired(c) ? 'Expired' : 'Expires'} {String(c.expMonth).padStart(2, '0')}/{String(c.expYear).slice(-2)}</span>
              </span>
              <button type="button" className="btn btn-tertiary btn-sm" onClick={() => remove(c)} disabled={removing !== null}>
                {removing === c.id ? 'Removing…' : 'Remove'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * Funds, shown inside Settings. Seller-only artists see their balance and payout
 * history; CLIENT and BOTH accounts can also add funds (paid with a saved card or
 * a Luhn-checked demo card), manage saved cards and see all of their activity.
 */
export default function FundsPanel({ user }) {
  const sellerOnly = user.role === 'ARTIST';
  const [wallet, setWallet] = useState(null);
  const [items, setItems] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [error, setError] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cards, setCards] = useState(null); // saved cards, shared by Add funds and the list

  useEffect(() => {
    if (sellerOnly) return undefined;
    let alive = true;
    paymentMethodsApi.list()
      .then((res) => alive && setCards(Array.isArray(res?.data) ? res.data : []))
      .catch(() => alive && setCards([])); // optional: a new card still works
    return () => { alive = false; };
  }, [sellerOnly]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [w, page] = await Promise.all([
        walletApi.get(),
        // Every entry that changed the balance (for a seller-only artist: payouts and
        // any Crab Court refund taken back from them).
        walletApi.transactions({ page: 1, limit: PAGE_SIZE }),
      ]);
      setWallet(w);
      setItems(page.items);
      setPagination(page.pagination);
    } catch (err) {
      setError(err);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function more() {
    setLoadingMore(true);
    try {
      const page = await walletApi.transactions({ page: pagination.page + 1, limit: PAGE_SIZE });
      setItems((list) => [...list, ...page.items]);
      setPagination(page.pagination);
    } catch (err) {
      setError(err);
    } finally {
      setLoadingMore(false);
    }
  }

  const hasMore = pagination && pagination.page < pagination.totalPages;

  return (
    <div className="stack">
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      {error && !wallet && (
        <div><button type="button" className="btn btn-secondary btn-sm" onClick={load}>Try again</button></div>
      )}

      <section className="surface-panel funds-balance" aria-labelledby="balance-title">
        <h3 id="balance-title" className="caption">Current balance</h3>
        <strong className="funds-amount" aria-live="polite">{wallet ? formatCents(wallet.balanceCents) : '…'}</strong>
        {wallet && !wallet.canAddFunds && <span className="caption">Seller-only accounts receive payouts here. Adding funds is for buying commissions.</span>}
      </section>

      {wallet?.canAddFunds && (
        <section className="surface-panel" aria-labelledby="add-funds-title">
          <h3 id="add-funds-title" className="h3-subheading">Add funds</h3>
          <p className="caption">Pick an amount, then the card that pays for it. Nothing is added until you confirm.</p>
          <AddFunds idPrefix="funds" limits={wallet} savedCards={cards} onAdded={() => load()} />
        </section>
      )}

      {!sellerOnly && <SavedCards cards={cards} setCards={setCards} />}

      <section className="surface-panel" aria-labelledby="activity-title">
        <h3 id="activity-title" className="h3-subheading">{sellerOnly ? 'Payout history' : 'Activity'}</h3>
        {pagination === null && !error && <p className="caption" role="status">Loading…</p>}
        {pagination && (
          <Ledger
            items={items}
            label={sellerOnly ? 'Earnings and payouts' : 'Funds activity'}
            emptyText={sellerOnly
              ? 'No payouts yet. When a commissioner pays a deposit or final balance, it shows up here.'
              : 'No activity yet. Top-ups, payments and payouts show up here.'}
          />
        )}
        {hasMore && (
          <div>
            <button type="button" className="btn btn-tertiary btn-sm" onClick={more} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : 'Show more'}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
