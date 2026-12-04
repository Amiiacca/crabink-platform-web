/**
 * Account funds ("My Funds"): thin controller matching docs/openapi.json
 * (GET /api/wallet, GET /api/wallet/transactions, POST /api/wallet/top-ups).
 * The wallet owner is always req.user.id; card data is rejected before anything else.
 */

import * as walletService from '../services/walletService.js';
import {
  CARD_BRANDS,
  CARD_TYPES,
  LAST4_REGEX,
  UUID_REGEX,
  assertPlainObject,
  checkAllowedKeys,
  checkInteger,
  checkString,
  isCardExpired,
  parsePaginationQuery,
  rejectCardData,
  throwIfErrors,
} from './validators.js';

const TRANSACTION_KINDS = new Set(['TOP_UP', 'PAYMENT', 'PAYOUT', 'REFUND']);
const TOP_UP_CARD_KEYS = ['cardType', 'brand', 'last4', 'expMonth', 'expYear'];

export async function getWallet(req, res) {
  return res.status(200).json(await walletService.getWallet(req.user));
}

export async function listWalletTransactions(req, res) {
  const qObj = req.query ?? {};
  const errors = [];
  checkString(qObj, 'kind', { enumSet: TRANSACTION_KINDS }, errors);
  const { page, limit } = parsePaginationQuery(qObj, errors);
  throwIfErrors(errors);
  return res.status(200).json(await walletService.listTransactions(req.user, { kind: qObj.kind, page, limit }));
}

/** TopUpCard: metadata of a card entered for this top-up only (never its number or CVV). */
function checkTopUpCard(card, errors) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    errors.push({ field: 'newCard', issue: 'Must be a JSON object' });
    return;
  }
  const before = errors.length;
  checkAllowedKeys(card, TOP_UP_CARD_KEYS, errors, 'newCard');
  checkString(card, 'cardType', { required: true, enumSet: CARD_TYPES }, errors, 'newCard');
  checkString(card, 'brand', { required: true, enumSet: CARD_BRANDS }, errors, 'newCard');
  checkString(card, 'last4', { required: true, pattern: LAST4_REGEX }, errors, 'newCard');
  checkInteger(card, 'expMonth', { required: true, min: 1, max: 12 }, errors, 'newCard');
  checkInteger(card, 'expYear', { required: true, min: 2000, max: 2100 }, errors, 'newCard');
  if (errors.length === before && isCardExpired(card.expMonth, card.expYear)) {
    errors.push({ field: 'newCard.expYear', issue: 'This card has expired' });
  }
}

export async function topUpWallet(req, res) {
  const body = assertPlainObject(req.body);
  rejectCardData(body);
  const errors = [];
  checkAllowedKeys(body, ['amountCents', 'paymentReference', 'savedPaymentMethodId', 'newCard'], errors);
  checkInteger(body, 'amountCents', { required: true, min: walletService.MIN_TOP_UP_CENTS, max: walletService.MAX_TOP_UP_CENTS }, errors);
  checkString(body, 'paymentReference', { required: true, minLength: 4, maxLength: 128, trim: true }, errors);
  // Every top-up is paid by card: a saved one, or one entered just for this top-up.
  const hasSaved = body.savedPaymentMethodId !== undefined;
  // The entered card is `newCard`: rejectCardData refuses any key named `card`.
  const hasCard = body.newCard !== undefined;
  if (hasSaved === hasCard) {
    errors.push({ field: 'savedPaymentMethodId', issue: 'Give exactly one of savedPaymentMethodId or newCard' });
  } else if (hasSaved) {
    checkString(body, 'savedPaymentMethodId', { required: true, pattern: UUID_REGEX }, errors);
  } else {
    checkTopUpCard(body.newCard, errors);
  }
  throwIfErrors(errors);

  const result = await walletService.topUp(req.user, {
    amountCents: body.amountCents,
    paymentReference: body.paymentReference.trim(),
    savedPaymentMethodId: hasSaved ? body.savedPaymentMethodId : null,
  });
  return res.status(201).json(result);
}
