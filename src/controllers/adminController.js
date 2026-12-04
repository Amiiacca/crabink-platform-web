/**
 * Thin Admin Controller — strictly matches docs/openapi.json
 * (GET /api/admin/disputes, operationId listActiveDisputes).
 */

import * as disputeService from '../services/disputeService.js';
import { checkString, parsePaginationQuery, throwIfErrors } from './validators.js';

const QUEUE_STATUSES = new Set(['OPEN', 'UNDER_REVIEW']);

export async function listActiveDisputes(req, res) {
  const qObj = req.query ?? {};
  const errors = [];
  checkString(qObj, 'status', { enumSet: QUEUE_STATUSES }, errors);
  const { page, limit } = parsePaginationQuery(qObj, errors);
  throwIfErrors(errors);
  return res.status(200).json(await disputeService.listActiveDisputes(req.user, { status: qObj.status, page, limit }));
}
