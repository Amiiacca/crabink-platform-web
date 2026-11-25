/**
 * Thin Tier Controller — strictly matches docs/openapi.json
 * (/api/tiers, /api/tiers/{id}, /api/artists/{id}/tiers).
 */

import { forbidden, unauthorized } from '../middleware/errorHandler.js';
import * as tierService from '../services/tierService.js';
import {
  UUID_REGEX,
  assertPlainObject,
  checkAllowedKeys,
  checkBoolean,
  checkInteger,
  checkString,
  parsePaginationQuery,
  parseQueryBoolean,
  parseQueryInt,
  parseUuid,
  throwIfErrors,
} from './validators.js';

export async function listTiers(req, res) {
  const qObj = req.query ?? {};
  const errors = [];

  checkString(qObj, 'q', { maxLength: 200 }, errors);
  if (qObj.artistId !== undefined && (typeof qObj.artistId !== 'string' || !UUID_REGEX.test(qObj.artistId))) {
    errors.push({ field: 'artistId', issue: 'Must be a valid UUID' });
  }
  const minPriceCents = parseQueryInt(qObj.minPriceCents, 'minPriceCents', { min: 100 }, errors);
  const maxPriceCents = parseQueryInt(qObj.maxPriceCents, 'maxPriceCents', { min: 100 }, errors);
  const { page, limit } = parsePaginationQuery(qObj, errors);

  if (minPriceCents !== undefined && maxPriceCents !== undefined && minPriceCents > maxPriceCents) {
    errors.push({ field: 'minPriceCents', issue: 'Must be <= maxPriceCents' });
  }
  throwIfErrors(errors);

  const result = await tierService.listTiers({
    q: qObj.q,
    artistId: qObj.artistId?.toLowerCase(),
    minPriceCents,
    maxPriceCents,
    page,
    limit,
  });
  return res.status(200).json(result);
}

export async function listArtistTiers(req, res) {
  const artistId = parseUuid(req.params.id, 'id');
  const errors = [];
  const includeInactive = parseQueryBoolean(req.query?.includeInactive, 'includeInactive', errors) ?? false;
  throwIfErrors(errors);

  if (includeInactive) {
    if (!req.user) throw unauthorized();
    if (req.user.id.toLowerCase() !== artistId) {
      throw forbidden('Only the owning artist may view inactive tiers.');
    }
  }

  const result = await tierService.listArtistTiers(artistId, { includeInactive });
  return res.status(200).json(result);
}

export async function createTier(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(
    body,
    [
      'title',
      'description',
      'mediumSummary',
      'basePriceCents',
      'estimatedTurnaroundDays',
      'updateIntervalDays',
      'maxRevisions',
      'isActive',
    ],
    errors,
  );
  checkString(body, 'title', { required: true, minLength: 2, maxLength: 120, trim: true }, errors);
  checkString(body, 'description', { required: true, minLength: 1, maxLength: 4000, trim: true }, errors);
  checkString(body, 'mediumSummary', { required: true, minLength: 2, maxLength: 255, trim: true }, errors);
  checkInteger(body, 'basePriceCents', { required: true, min: 100, max: 100000000 }, errors);
  checkInteger(body, 'estimatedTurnaroundDays', { required: true, min: 1, max: 365 }, errors);
  checkInteger(body, 'updateIntervalDays', { required: true, min: 1, max: 90 }, errors);
  checkInteger(body, 'maxRevisions', { min: 0, max: 20 }, errors);
  checkBoolean(body, 'isActive', {}, errors);
  throwIfErrors(errors);

  const tier = await tierService.createTier(req.user.id, body);
  return res.status(201).json(tier);
}

export async function updateTier(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(
    body,
    [
      'title',
      'description',
      'mediumSummary',
      'basePriceCents',
      'estimatedTurnaroundDays',
      'updateIntervalDays',
      'maxRevisions',
      'isActive',
    ],
    errors,
  );
  checkString(body, 'title', { minLength: 2, maxLength: 120, trim: true }, errors);
  checkString(body, 'description', { minLength: 1, maxLength: 4000, trim: true }, errors);
  checkString(body, 'mediumSummary', { minLength: 2, maxLength: 255, trim: true }, errors);
  checkInteger(body, 'basePriceCents', { min: 100, max: 100000000 }, errors);
  checkInteger(body, 'estimatedTurnaroundDays', { min: 1, max: 365 }, errors);
  checkInteger(body, 'updateIntervalDays', { min: 1, max: 90 }, errors);
  checkInteger(body, 'maxRevisions', { min: 0, max: 20 }, errors);
  checkBoolean(body, 'isActive', {}, errors);
  throwIfErrors(errors);

  const updated = await tierService.updateTier(req.tier.id, req.user.id, body);
  return res.status(200).json(updated);
}
