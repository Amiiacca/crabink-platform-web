/**
 * Saved payment methods. The owner is always req.user.id; card numbers and
 * security codes are rejected before any other check (rejectCardData).
 */

import * as paymentMethodService from '../services/paymentMethodService.js';
import {
  CARD_BRANDS,
  CARD_TYPES,
  CARDHOLDER_NAME_REGEX,
  LAST4_REGEX,
  assertPlainObject,
  checkAllowedKeys,
  checkInteger,
  checkString,
  isCardExpired,
  parseUuid,
  rejectCardData,
  throwIfErrors,
} from './validators.js';

const SAVE_KEYS = ['cardType', 'brand', 'last4', 'expMonth', 'expYear', 'cardholderName'];

export async function listPaymentMethods(req, res) {
  const result = await paymentMethodService.listPaymentMethods(req.user.id);
  return res.status(200).json(result);
}

export async function savePaymentMethod(req, res) {
  const body = assertPlainObject(req.body);
  rejectCardData(body);

  const errors = [];
  checkAllowedKeys(body, SAVE_KEYS, errors);
  checkString(body, 'cardType', { required: true, enumSet: CARD_TYPES }, errors);
  checkString(body, 'brand', { required: true, enumSet: CARD_BRANDS }, errors);
  checkString(body, 'last4', { required: true, pattern: LAST4_REGEX }, errors);
  checkInteger(body, 'expMonth', { required: true, min: 1, max: 12 }, errors);
  checkInteger(body, 'expYear', { required: true, min: 2000, max: 2100 }, errors);
  checkString(
    body,
    'cardholderName',
    { required: true, minLength: 2, maxLength: 80, trim: true, pattern: CARDHOLDER_NAME_REGEX },
    errors,
  );
  throwIfErrors(errors);

  if (isCardExpired(body.expMonth, body.expYear)) {
    throwIfErrors([{ field: 'expYear', issue: 'This card has expired' }]);
  }

  const saved = await paymentMethodService.savePaymentMethod(req.user.id, {
    cardType: body.cardType,
    brand: body.brand,
    last4: body.last4,
    expMonth: body.expMonth,
    expYear: body.expYear,
    cardholderName: body.cardholderName.trim(),
  });
  return res.status(201).json(saved);
}

export async function deletePaymentMethod(req, res) {
  const id = parseUuid(req.params.id, 'id');
  await paymentMethodService.deletePaymentMethod(req.user.id, id);
  return res.status(204).end();
}
