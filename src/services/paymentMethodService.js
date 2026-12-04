/**
 * Saved payment methods (docs/openapi.json → PaymentMethods).
 *
 * Only safe card metadata is stored (see db/migrations/002_saved_payment_methods.sql).
 * Every statement is parameterized and scoped with `user_id = $n` bound to the
 * session user, so one user can never read or delete another user's methods.
 */

import { randomBytes } from 'node:crypto';
import { query, withTransaction } from '../config/postgres.js';
import { loadOwnedPaymentMethod } from '../middleware/bola.js';
import { conflict, notFound, validationError } from '../middleware/errorHandler.js';
import { isCardExpired } from '../controllers/validators.js';

export const MAX_SAVED_METHODS_PER_USER = 10;

function serializePaymentMethod(row) {
  return {
    id: row.id,
    cardType: row.card_type,
    brand: row.brand,
    last4: row.last4,
    expMonth: Number(row.exp_month),
    expYear: Number(row.exp_year),
    cardholderName: row.cardholder_name,
    paymentRef: row.payment_ref,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** Opaque reference, never derived from card data: "pm_" + 32 hex characters. */
const newPaymentRef = () => `pm_${randomBytes(16).toString('hex')}`;

export async function listPaymentMethods(userId) {
  const { rows } = await query(
    `SELECT id, card_type, brand, last4, exp_month, exp_year, cardholder_name, payment_ref, created_at
       FROM saved_payment_methods
      WHERE user_id = $1
      ORDER BY created_at DESC, id
      LIMIT $2`,
    [userId, MAX_SAVED_METHODS_PER_USER],
  );
  return { data: rows.map(serializePaymentMethod) };
}

export async function savePaymentMethod(userId, input) {
  return withTransaction(async (tx) => {
    // Lock the owner row so two parallel saves cannot both pass the limit check.
    const owner = await tx.query('SELECT id FROM users WHERE id = $1 AND is_active = TRUE FOR UPDATE', [userId]);
    if (owner.rows.length === 0) throw notFound('User not found.');

    const { rows: [{ count }] } = await tx.query(
      'SELECT COUNT(*)::int AS count FROM saved_payment_methods WHERE user_id = $1',
      [userId],
    );
    if (count >= MAX_SAVED_METHODS_PER_USER) {
      throw conflict(`You can save up to ${MAX_SAVED_METHODS_PER_USER} payment methods. Remove one first.`);
    }

    const { rows } = await tx.query(
      `INSERT INTO saved_payment_methods
              (user_id, card_type, brand, last4, exp_month, exp_year, cardholder_name, payment_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT ON CONSTRAINT uq_spm_user_card DO NOTHING
       RETURNING id, card_type, brand, last4, exp_month, exp_year, cardholder_name, payment_ref, created_at`,
      [
        userId,
        input.cardType,
        input.brand,
        input.last4,
        input.expMonth,
        input.expYear,
        input.cardholderName,
        newPaymentRef(),
      ],
    );
    if (rows.length === 0) throw conflict('This card is already saved.');
    return serializePaymentMethod(rows[0]);
  });
}

export async function deletePaymentMethod(userId, methodId) {
  const { rowCount } = await query(
    'DELETE FROM saved_payment_methods WHERE id = $1 AND user_id = $2',
    [methodId, userId],
  );
  if (rowCount === 0) throw notFound('Saved payment method not found.');
}

/**
 * For checkout: inside the caller's payment transaction, confirm the method
 * belongs to the payer (404 otherwise) and has not expired (422).
 */
export async function assertUsablePaymentMethod(tx, methodId, userId) {
  const method = await loadOwnedPaymentMethod(tx, methodId, userId);
  if (isCardExpired(Number(method.exp_month), Number(method.exp_year))) {
    throw validationError([{ field: 'savedPaymentMethodId', issue: 'This saved card has expired' }]);
  }
  return method;
}
