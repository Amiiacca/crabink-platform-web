/**
 * Thin Order Updates Controller — strictly matches docs/openapi.json
 * (/api/orders/{id}/updates).
 */

import * as updateService from '../services/updateService.js';
import {
  DATA_IMAGE_REGEX,
  HTTP_URL_REGEX,
  MAX_IMAGE_SRC_LENGTH,
  MAX_REFERENCE_IMAGES,
  MAX_SKETCH_PREVIEW_SIDE,
  ORDER_UPDATE_TYPES,
  assertPlainObject,
  checkAllowedKeys,
  checkReferenceImages,
  checkString,
  dataImageDimensions,
  isSafeImageSrc,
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

  checkAllowedKeys(body, ['updateType', 'notes', 'previewAssetUrl', 'referenceImages'], errors);
  checkString(body, 'updateType', { required: true, enumSet: ORDER_UPDATE_TYPES }, errors);
  checkString(body, 'notes', { required: true, minLength: 1, maxLength: 5000, trim: true }, errors);
  checkString(body, 'previewAssetUrl', { nullable: true, maxLength: MAX_IMAGE_SRC_LENGTH }, errors);
  checkPreview(body, errors);
  checkReferenceImages(body, 'referenceImages', errors);
  const references = Array.isArray(body.referenceImages) ? body.referenceImages : [];
  if (references.length > 0 && body.updateType !== 'REVISION_NOTE') {
    errors.push({ field: 'referenceImages', issue: 'Only a REVISION_NOTE can carry reference pictures' });
  }
  const pictureCount = references.length + (typeof body.previewAssetUrl === 'string' ? 1 : 0);
  if (references.length <= MAX_REFERENCE_IMAGES && pictureCount > MAX_REFERENCE_IMAGES) {
    errors.push({
      field: 'referenceImages',
      issue: `At most ${MAX_REFERENCE_IMAGES} pictures in total, counting previewAssetUrl`,
    });
  }
  throwIfErrors(errors);

  const update = await updateService.createOrderUpdate(req.order.id, req.user.id, {
    updateType: body.updateType,
    notes: body.notes,
    previewAssetUrl: typeof body.previewAssetUrl === 'string' ? body.previewAssetUrl.trim() : null,
    referenceImages: references,
  });
  return res.status(201).json(update);
}

/**
 * previewAssetUrl: an http(s) address, or an uploaded data:image whose bytes
 * match its type. An uploaded SKETCH must be a reduced-resolution preview.
 */
function checkPreview(body, errors) {
  const value = typeof body.previewAssetUrl === 'string' ? body.previewAssetUrl.trim() : null;
  if (value === null || value.length > MAX_IMAGE_SRC_LENGTH) return;
  if (HTTP_URL_REGEX.test(value)) return;
  if (!DATA_IMAGE_REGEX.test(value) || !isSafeImageSrc(value)) {
    errors.push({ field: 'previewAssetUrl', issue: 'Must be an http(s) URL or a PNG, JPEG, WebP or GIF data:image URL' });
    return;
  }
  if (body.updateType === 'SKETCH') {
    const size = dataImageDimensions(value);
    if (!size || Math.max(size.width, size.height) > MAX_SKETCH_PREVIEW_SIDE) {
      errors.push({
        field: 'previewAssetUrl',
        issue: `An uploaded sketch must be a reduced-resolution preview, at most ${MAX_SKETCH_PREVIEW_SIDE}px on its longest side`,
      });
    }
  }
}
