/**
 * Thin Deliverables & Final Payment Controller — strictly matches docs/openapi.json
 * (/api/orders/{id}/deliverable, /api/orders/{id}/pay-final).
 */

import * as deliverableService from '../services/deliverableService.js';
import {
  HTTP_URL_REGEX,
  SHA256_REGEX,
  assertPlainObject,
  checkAllowedKeys,
  checkString,
  parseQueryBoolean,
  throwIfErrors,
} from './validators.js';

export async function getOrderDeliverable(req, res) {
  const errors = [];
  const requireUnlocked =
    parseQueryBoolean(req.query?.requireUnlocked, 'requireUnlocked', errors) ?? false;
  throwIfErrors(errors);

  const deliverable = await deliverableService.getOrderDeliverable(
    req.order.id,
    req.order,
    req.orderRole,
    { requireUnlocked },
  );
  return res.status(200).json(deliverable);
}

export async function submitOrderDeliverable(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['watermarkPreviewUrl', 'finalAssetKey', 'finalFileSha256'], errors);
  checkString(body, 'watermarkPreviewUrl', { required: true, pattern: HTTP_URL_REGEX, trim: true }, errors);
  checkString(body, 'finalAssetKey', { required: true, minLength: 3, maxLength: 512, trim: true }, errors);
  if (typeof body.finalAssetKey === 'string' && body.finalAssetKey.includes('..')) {
    errors.push({ field: 'finalAssetKey', issue: 'Must not contain path traversal segments (..)' });
  }
  checkString(body, 'finalFileSha256', { nullable: true, pattern: SHA256_REGEX }, errors);
  throwIfErrors(errors);

  const deliverable = await deliverableService.submitOrderDeliverable(
    req.order.id,
    req.user.id,
    body,
  );
  return res.status(201).json(deliverable);
}

export async function payOrderFinal(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['paymentReference', 'idempotencyKey'], errors);
  checkString(body, 'paymentReference', { required: true, minLength: 4, maxLength: 128, trim: true }, errors);
  checkString(body, 'idempotencyKey', { minLength: 8, maxLength: 128, trim: true }, errors);
  throwIfErrors(errors);

  const result = await deliverableService.payOrderFinal(req.order.id, req.user.id, body);
  return res.status(200).json(result);
}
