/**
 * Account funds ("My Funds", docs/openapi.json → Wallet) and the payouts ledger.
 *
 * Tables: user_wallets (one balance row per user, created on first use) and
 * wallet_transactions (append-only ledger), db/migrations/005_account_funds_and_order_archive.sql.
 *
 * Constitution Rules 2 & 3:
 *   - Every statement is static, parameterized SQL scoped to the session user
 *     (`user_id = $1` from req.user.id), never to an id from the request body.
 *   - Balances only change inside a transaction that also writes the ledger
 *     row. Order payments call recordOrderPayment() inside the payment's own
 *     transaction, after the order row is locked; wallet rows are then locked
 *     in user-id order so two concurrent payments can never deadlock.
 *   - balance_cents has a CHECK (>= 0); a debit is a guarded UPDATE
 *     (`balance_cents >= amount`), so a balance can never go negative.
 */

import { query, withTransaction } from '../config/postgres.js';
import { HttpError, conflict, forbidden } from '../middleware/errorHandler.js';
import { assertUsablePaymentMethod } from './paymentMethodService.js';
import { buildPagination, toIso } from './serializers.js';

export const MIN_TOP_UP_CENTS = 100; // $1
export const MAX_TOP_UP_CENTS = 100000; // $1,000
export const MAX_BALANCE_CENTS = 1000000; // a top-up may not take the balance above $10,000

const FUNDING_ROLES = new Set(['CLIENT', 'BOTH']);
const WALLET_ROLES = new Set(['CLIENT', 'ARTIST', 'BOTH']);

const dollars = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;

function assertWalletRole(user) {
  if (!WALLET_ROLES.has(user?.role)) throw forbidden('Account funds are for CLIENT, ARTIST and BOTH accounts.');
}

function serializeWallet(balanceCents, role) {
  return {
    balanceCents: Number(balanceCents ?? 0),
    currency: 'USD',
    canAddFunds: FUNDING_ROLES.has(role),
    minTopUpCents: MIN_TOP_UP_CENTS,
    maxTopUpCents: MAX_TOP_UP_CENTS,
    maxBalanceCents: MAX_BALANCE_CENTS,
  };
}

/** Effect on the balance follows from kind + method (not stored: 3NF). */
export function balanceChange(row) {
  const amount = Number(row.amount_cents);
  if (row.kind === 'TOP_UP' || row.kind === 'PAYOUT') return amount;
  if (row.kind === 'REFUND') {
    // Buyer: back to the balance (+) or to the card (0). Artist (method NULL): taken back (−).
    if (row.method === 'ACCOUNT_FUNDS') return amount;
    return row.method === 'CARD' ? 0 : -amount;
  }
  return row.method === 'ACCOUNT_FUNDS' ? -amount : 0;
}

export function serializeWalletTransaction(row) {
  return {
    id: row.id,
    kind: row.kind,
    stage: row.stage ?? null,
    method: row.method ?? null,
    amountCents: Number(row.amount_cents),
    balanceChangeCents: balanceChange(row),
    orderId: row.order_id ?? null,
    pieceTitle: row.piece_title ?? null,
    counterpartyName: row.counterparty_name ?? null,
    paymentReference: row.payment_reference ?? null,
    createdAt: toIso(row.created_at),
  };
}

// ---------------------------------------------------------------------------
// GET /api/wallet
// ---------------------------------------------------------------------------
export async function getWallet(user) {
  assertWalletRole(user);
  const { rows } = await query('SELECT balance_cents FROM user_wallets WHERE user_id = $1', [user.id]);
  return serializeWallet(rows[0]?.balance_cents ?? 0, user.role);
}

// ---------------------------------------------------------------------------
// GET /api/wallet/transactions
// ---------------------------------------------------------------------------
const LIST_TRANSACTIONS_SQL = `
WITH matches AS (
  SELECT t.id, t.kind, t.stage, t.method, t.amount_cents, t.order_id,
         t.payment_reference, t.created_at,
         ct.title AS piece_title,
         CASE t.kind
           WHEN 'PAYMENT' THEN artist_user.display_name
           WHEN 'PAYOUT'  THEN client_user.display_name
           WHEN 'REFUND'  THEN CASE WHEN t.method IS NULL THEN client_user.display_name
                                   ELSE artist_user.display_name END
         END AS counterparty_name
    FROM wallet_transactions t
    LEFT JOIN commission_orders o        ON o.id = t.order_id
    LEFT JOIN commission_tiers ct        ON ct.id = o.tier_id
    LEFT JOIN users artist_user          ON artist_user.id = o.artist_id
    LEFT JOIN users client_user          ON client_user.id = o.client_id
   WHERE t.user_id = $1::uuid
     AND ($2::varchar IS NULL OR t.kind = $2::varchar)
)
SELECT (SELECT COUNT(*)::int FROM matches) AS total_items,
       COALESCE((
         SELECT json_agg(p ORDER BY p.created_at DESC, p.id)
           FROM (SELECT * FROM matches
                  ORDER BY created_at DESC, id
                  LIMIT $3::int OFFSET $4::int) p
       ), '[]'::json) AS items`;

export async function listTransactions(user, { kind, page = 1, limit = 20 }) {
  assertWalletRole(user);
  const { rows } = await query(LIST_TRANSACTIONS_SQL, [user.id, kind ?? null, limit, (page - 1) * limit]);
  return {
    items: (rows[0]?.items ?? []).map(serializeWalletTransaction),
    pagination: buildPagination(page, limit, rows[0]?.total_items ?? 0),
  };
}

// ---------------------------------------------------------------------------
// POST /api/wallet/top-ups
// ---------------------------------------------------------------------------
/**
 * Adds funds, paid by card. With `savedPaymentMethodId` the saved card is
 * checked inside the same transaction: it must belong to this user (404) and
 * not be expired (422). A card entered just for this top-up was validated by
 * the controller (metadata only; its number and CVV never reach the API).
 */
export async function topUp(user, { amountCents, paymentReference, savedPaymentMethodId = null }) {
  if (!FUNDING_ROLES.has(user?.role)) {
    throw forbidden('Only CLIENT and BOTH accounts can add funds. Seller-only accounts receive payouts.');
  }
  return withTransaction(async (tx) => {
    if (savedPaymentMethodId) await assertUsablePaymentMethod(tx, savedPaymentMethodId, user.id);
    await tx.query(
      'INSERT INTO user_wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
      [user.id],
    );
    const locked = await tx.query(
      'SELECT balance_cents FROM user_wallets WHERE user_id = $1 FOR UPDATE',
      [user.id],
    );
    const balance = Number(locked.rows[0].balance_cents);
    if (balance + amountCents > MAX_BALANCE_CENTS) {
      throw conflict(
        `That would take your balance above ${dollars(MAX_BALANCE_CENTS)}. You can add up to ${dollars(Math.max(0, MAX_BALANCE_CENTS - balance))} right now.`,
      );
    }
    const updated = await tx.query(
      `UPDATE user_wallets
          SET balance_cents = balance_cents + $2
        WHERE user_id = $1
        RETURNING balance_cents`,
      [user.id, amountCents],
    );
    const entry = await tx.query(
      `INSERT INTO wallet_transactions (user_id, kind, method, amount_cents, payment_reference)
       VALUES ($1, 'TOP_UP', 'CARD', $2, $3)
       RETURNING id, kind, stage, method, amount_cents, order_id, payment_reference, created_at`,
      [user.id, amountCents, paymentReference],
    );
    return {
      wallet: serializeWallet(updated.rows[0].balance_cents, user.role),
      transaction: serializeWalletTransaction(entry.rows[0]),
    };
  });
}

// ---------------------------------------------------------------------------
// Order payments (called inside payOrderDeposit / payOrderFinal transactions)
// ---------------------------------------------------------------------------

/**
 * Moves the money for one paid order stage, inside the caller's transaction
 * (the order row must already be locked and updated):
 *   - ACCOUNT_FUNDS: debits the client (409 INSUFFICIENT_FUNDS when too low;
 *     the caller's transaction then rolls back the order change too).
 *   - Always: credits the artist, and writes a PAYMENT entry for the client
 *     and a PAYOUT entry for the artist.
 *
 * @param {{ query: Function }} tx
 * @param {{ orderId: string, clientId: string, artistId: string, stage: 'DEPOSIT'|'FINAL',
 *           amountCents: number, source: 'CARD'|'ACCOUNT_FUNDS', paymentReference: string|null }} payment
 */
export async function recordOrderPayment(tx, { orderId, clientId, artistId, stage, amountCents, source, paymentReference }) {
  await tx.query(
    'INSERT INTO user_wallets (user_id) VALUES ($1), ($2) ON CONFLICT (user_id) DO NOTHING',
    [clientId, artistId],
  );
  // Lock both balances in a fixed (user id) order.
  await tx.query(
    'SELECT user_id FROM user_wallets WHERE user_id = ANY($1::uuid[]) ORDER BY user_id FOR UPDATE',
    [[clientId, artistId]],
  );

  if (source === 'ACCOUNT_FUNDS') {
    const debit = await tx.query(
      `UPDATE user_wallets
          SET balance_cents = balance_cents - $2
        WHERE user_id = $1 AND balance_cents >= $2
        RETURNING balance_cents`,
      [clientId, amountCents],
    );
    if (debit.rows.length === 0) {
      const { rows } = await tx.query('SELECT balance_cents FROM user_wallets WHERE user_id = $1', [clientId]);
      const balance = Number(rows[0]?.balance_cents ?? 0);
      throw new HttpError(409, 'INSUFFICIENT_FUNDS', `Not enough funds: this payment is ${dollars(amountCents)} and your balance is ${dollars(balance)}.`, [
        { field: 'paymentSource', issue: `Add at least ${dollars(amountCents - balance)} to pay with account funds` },
      ]);
    }
  }

  await tx.query(
    'UPDATE user_wallets SET balance_cents = balance_cents + $2 WHERE user_id = $1',
    [artistId, amountCents],
  );
  await tx.query(
    `INSERT INTO wallet_transactions (user_id, kind, stage, method, amount_cents, order_id, payment_reference)
     VALUES ($1, 'PAYMENT', $3, $4, $5, $6, $7),
            ($2, 'PAYOUT',  $3, NULL, $5, $6, $7)`,
    [clientId, artistId, stage, source, amountCents, orderId, paymentReference],
  );
}
