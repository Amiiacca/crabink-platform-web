/**
 * Thin Disputes Controller — strictly matches docs/openapi.json
 * (/api/orders/{id}/dispute).
 */

import * as disputeService from '../services/disputeService.js';
import {
  DISPUTE_REASON_CODES,
  assertPlainObject,
  checkAllowedKeys,
  checkString,
  throwIfErrors,
} from './validators.js';

export async function getOrderDisputes(req, res) {
  const result = await disputeService.getOrderDisputes(req.order.id, req.user);
  return res.status(200).json(result);
}

export async function openOrderDispute(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['reasonCode', 'details'], errors);
  checkString(body, 'reasonCode', { required: true, enumSet: DISPUTE_REASON_CODES }, errors);
  checkString(body, 'details', { required: true, minLength: 10, maxLength: 5000, trim: true }, errors);
  throwIfErrors(errors);

  const dispute = await disputeService.openOrderDispute(req.order.id, req.user.id, body);
  return res.status(201).json(dispute);
}
