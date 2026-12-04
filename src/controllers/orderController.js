/**
 * Thin Order Controller — strictly matches docs/openapi.json
 * (/api/orders, /api/orders/{id}, /api/orders/{id}/pay-deposit).
 */

import * as orderService from '../services/orderService.js';
import {
  ORDER_STATUSES,
  ORDER_TRANSITION_ACTIONS,
  UUID_REGEX,
  assertPlainObject,
  checkAllowedKeys,
  checkString,
  parsePaginationQuery,
  parseQueryBoolean,
  paymentFromBody,
  throwIfErrors,
  validatePaymentRequest,
} from './validators.js';

const ORDER_ROLE_FILTERS = new Set(['client', 'artist', 'all']);

export async function listOrders(req, res) {
  const qObj = req.query ?? {};
  const errors = [];

  checkString(qObj, 'role', { enumSet: ORDER_ROLE_FILTERS }, errors);
  checkString(qObj, 'status', { enumSet: ORDER_STATUSES }, errors);
  const archived = parseQueryBoolean(qObj.archived, 'archived', errors) ?? false;
  const { page, limit } = parsePaginationQuery(qObj, errors);
  throwIfErrors(errors);

  const result = await orderService.listOrders(req.user.id, {
    role: qObj.role ?? 'all',
    status: qObj.status,
    archived,
    page,
    limit,
  });
  return res.status(200).json(result);
}

export async function createOrder(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['tierId', 'briefSummary'], errors);
  checkString(body, 'tierId', { required: true, pattern: UUID_REGEX }, errors);
  checkString(body, 'briefSummary', { required: true, minLength: 10, maxLength: 5000, trim: true }, errors);
  throwIfErrors(errors);

  const order = await orderService.createOrder(req.user.id, {
    tierId: body.tierId.toLowerCase(),
    briefSummary: body.briefSummary,
  });
  return res.status(201).json(order);
}

export async function getOrderById(req, res) {
  const detail = await orderService.getOrderById(req.order.id, req.user);
  return res.status(200).json(detail);
}

export async function transitionOrder(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['action', 'reason'], errors);
  checkString(body, 'action', { required: true, enumSet: ORDER_TRANSITION_ACTIONS }, errors);
  checkString(body, 'reason', { maxLength: 1000 }, errors);
  throwIfErrors(errors);

  const updated = await orderService.transitionOrder(req.order.id, req.user.id, body);
  return res.status(200).json(updated);
}

export async function payOrderDeposit(req, res) {
  const body = assertPlainObject(req.body);
  validatePaymentRequest(body);

  const updated = await orderService.payOrderDeposit(req.order.id, req.user.id, paymentFromBody(body));
  return res.status(200).json(updated);
}

/** PUT /api/orders/{id}/archive — for the caller only. */
export async function archiveOrder(req, res) {
  return res.status(200).json(await orderService.setOrderArchived(req.order.id, req.user.id, true));
}

/** DELETE /api/orders/{id}/archive — for the caller only. */
export async function unarchiveOrder(req, res) {
  return res.status(200).json(await orderService.setOrderArchived(req.order.id, req.user.id, false));
}

/** DELETE /api/orders/{id} — permanent, for the caller only. */
export async function deleteOrder(req, res) {
  await orderService.deleteOrderForUser(req.order.id, req.user.id);
  return res.status(204).end();
}
