/**
 * Thin Disputes Controller — strictly matches docs/openapi.json
 * (/api/orders/{id}/dispute).
 */

import * as disputeService from '../services/disputeService.js';
import {
  DISPUTE_REASON_CODES,
  DISPUTE_RESOLUTION_ACTIONS,
  assertPlainObject,
  checkAllowedKeys,
  checkString,
  parseUuid,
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

export async function resolveOrderDispute(req, res) {
  const orderId = parseUuid(req.params.id, 'id');
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['resolutionStatus', 'resolutionNotes'], errors);
  checkString(body, 'resolutionStatus', { required: true, enumSet: DISPUTE_RESOLUTION_ACTIONS }, errors);
  checkString(body, 'resolutionNotes', { minLength: 10, maxLength: 5000, trim: true }, errors);
  if (
    typeof body.resolutionStatus === 'string'
    && body.resolutionStatus !== 'UNDER_REVIEW'
    && body.resolutionNotes === undefined
  ) {
    errors.push({ field: 'resolutionNotes', issue: 'Required for a terminal resolution' });
  }
  throwIfErrors(errors);

  const result = await disputeService.resolveOrderDispute(orderId, req.user, body);
  return res.status(200).json(result);
}
