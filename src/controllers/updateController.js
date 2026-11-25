/**
 * Thin Order Updates Controller — strictly matches docs/openapi.json
 * (/api/orders/{id}/updates).
 */

import * as updateService from '../services/updateService.js';
import {
  HTTP_URL_REGEX,
  ORDER_UPDATE_TYPES,
  assertPlainObject,
  checkAllowedKeys,
  checkString,
  parsePaginationQuery,
  throwIfErrors,
} from './validators.js';

export async function listOrderUpdates(req, res) {
  const qObj = req.query ?? {};
  const errors = [];

  checkString(qObj, 'updateType', { enumSet: ORDER_UPDATE_TYPES }, errors);
  const { page, limit } = parsePaginationQuery(qObj, errors);
  throwIfErrors(errors);

  const result = await updateService.listOrderUpdates(req.order.id, req.user, {
    updateType: qObj.updateType,
    page,
    limit,
  });
  return res.status(200).json(result);
}

export async function createOrderUpdate(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['updateType', 'notes', 'previewAssetUrl'], errors);
  checkString(body, 'updateType', { required: true, enumSet: ORDER_UPDATE_TYPES }, errors);
  checkString(body, 'notes', { required: true, minLength: 1, maxLength: 5000, trim: true }, errors);
  checkString(body, 'previewAssetUrl', { nullable: true, pattern: HTTP_URL_REGEX, trim: true }, errors);
  throwIfErrors(errors);

  const update = await updateService.createOrderUpdate(req.order.id, req.user.id, body);
  return res.status(201).json(update);
}
