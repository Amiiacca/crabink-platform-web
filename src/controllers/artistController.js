/**
 * Thin Artist Controller — strictly matches docs/openapi.json (/api/artists/*).
 */

import * as artistService from '../services/artistService.js';
import {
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
  validateShowcaseInput,
} from './validators.js';

export async function listArtists(req, res) {
  const qObj = req.query ?? {};
  const errors = [];

  checkString(qObj, 'q', { maxLength: 200 }, errors);
  checkString(qObj, 'medium', { maxLength: 60 }, errors);
  checkString(qObj, 'tag', { maxLength: 40 }, errors);
  const acceptingCommissions = parseQueryBoolean(qObj.acceptingCommissions, 'acceptingCommissions', errors);
  const minPriceCents = parseQueryInt(qObj.minPriceCents, 'minPriceCents', { min: 100 }, errors);
  const maxPriceCents = parseQueryInt(qObj.maxPriceCents, 'maxPriceCents', { min: 100 }, errors);
  const { page, limit } = parsePaginationQuery(qObj, errors);

  if (minPriceCents !== undefined && maxPriceCents !== undefined && minPriceCents > maxPriceCents) {
    errors.push({ field: 'minPriceCents', issue: 'Must be <= maxPriceCents' });
  }
  throwIfErrors(errors);

  const result = await artistService.listArtists({
    q: qObj.q,
    medium: qObj.medium,
    tag: qObj.tag,
    acceptingCommissions,
    minPriceCents,
    maxPriceCents,
    page,
    limit,
  });
  return res.status(200).json(result);
}

export async function createArtistProfile(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(
    body,
    ['bio', 'acceptingCommissions', 'defaultUpdateDays', 'gracePeriodDays', 'showcase', 'sellerOnly'],
    errors,
  );
  checkString(body, 'bio', { maxLength: 4000 }, errors);
  checkBoolean(body, 'acceptingCommissions', {}, errors);
  checkBoolean(body, 'sellerOnly', {}, errors);
  checkInteger(body, 'defaultUpdateDays', { min: 1, max: 90 }, errors);
  checkInteger(body, 'gracePeriodDays', { min: 0, max: 30 }, errors);
  if (body.showcase !== undefined) {
    validateShowcaseInput(body.showcase, errors);
  }
  throwIfErrors(errors);

  const profile = await artistService.createArtistProfile(req.user.id, body);
  return res.status(201).json(profile);
}

export async function getArtistById(req, res) {
  const artistId = parseUuid(req.params.id, 'id');
  const artist = await artistService.getArtistById(artistId);
  return res.status(200).json(artist);
}

/** Auto-close limit: null turns it off, otherwise an integer 1..100. */
function checkCommissionCap(body, errors) {
  if (body.commissionCap === null) return;
  checkInteger(body, 'commissionCap', { min: 1, max: 100 }, errors);
}

export async function updateArtistProfile(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(
    body,
    ['bio', 'acceptingCommissions', 'defaultUpdateDays', 'gracePeriodDays', 'showcase', 'sellerOnly', 'commissionCap'],
    errors,
  );
  checkString(body, 'bio', { maxLength: 4000 }, errors);
  checkBoolean(body, 'acceptingCommissions', {}, errors);
  checkBoolean(body, 'sellerOnly', {}, errors);
  checkInteger(body, 'defaultUpdateDays', { min: 1, max: 90 }, errors);
  checkInteger(body, 'gracePeriodDays', { min: 0, max: 30 }, errors);
  checkCommissionCap(body, errors);
  if (body.showcase !== undefined) {
    validateShowcaseInput(body.showcase, errors);
  }
  throwIfErrors(errors);

  const updated = await artistService.updateArtistProfile(req.user.id, body);
  return res.status(200).json(updated);
}
