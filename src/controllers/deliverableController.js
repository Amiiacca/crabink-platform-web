/**
 * Thin Deliverables & Final Payment Controller — strictly matches docs/openapi.json
 * (/api/orders/{id}/deliverable, /api/orders/{id}/deliverable/file,
 * /api/orders/{id}/pay-final).
 */

import * as deliverableService from '../services/deliverableService.js';
import {
  ASSET_KEY_REGEX,
  DATA_IMAGE_REGEX,
  HTTPS_URL_REGEX,
  HTTP_URL_REGEX,
  MAX_FINAL_IMAGE_BYTES,
  MAX_FINAL_IMAGE_CHARS,
  MAX_IMAGE_SRC_LENGTH,
  MAX_SKETCH_PREVIEW_SIDE,
  SHA256_REGEX,
  dataImageDimensions,
  decodeDataImage,
  isSafeImageSrc,
  assertPlainObject,
  checkAllowedKeys,
  checkString,
  parseQueryBoolean,
  throwIfErrors,
  paymentFromBody,
  validatePaymentRequest,
} from './validators.js';

export async function getOrderDeliverable(req, res) {
  const errors = [];
  const requireUnlocked =
    parseQueryBoolean(req.query?.requireUnlocked, 'requireUnlocked', errors) ?? false;
  throwIfErrors(errors);

  const deliverable = await deliverableService.getOrderDeliverable(
    req.order.id,
    req.user,
    { requireUnlocked },
  );
  return res.status(200).json(deliverable);
}

export async function submitOrderDeliverable(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(
    body,
    ['watermarkPreviewUrl', 'finalImage', 'finalAssetUrl', 'finalAssetKey', 'finalFileSha256'],
    errors,
  );
  checkString(body, 'watermarkPreviewUrl', { required: true, maxLength: MAX_IMAGE_SRC_LENGTH }, errors);
  checkWatermarkPreview(body, errors);

  // Exactly one way to provide the final file.
  const given = FINAL_SOURCES.filter((k) => body[k] !== undefined && body[k] !== null);
  if (given.length !== 1) {
    errors.push({ field: given[1] ?? 'finalImage', issue: 'Provide exactly one of finalImage, finalAssetUrl or finalAssetKey' });
  }
  let finalImage = null;
  if (body.finalImage !== undefined && body.finalImage !== null) {
    if (typeof body.finalImage !== 'string') {
      errors.push({ field: 'finalImage', issue: 'Must be a string' });
    } else if (body.finalImage.length > MAX_FINAL_IMAGE_CHARS) {
      errors.push({ field: 'finalImage', issue: 'Must be at most 8 MiB once decoded' });
    } else {
      finalImage = decodeDataImage(body.finalImage, MAX_FINAL_IMAGE_BYTES);
      if (!finalImage) {
        errors.push({ field: 'finalImage', issue: 'Must be a PNG, JPEG, WebP or GIF data:image URL of at most 8 MiB whose bytes match its type' });
      }
    }
    if (body.finalFileSha256 !== undefined && body.finalFileSha256 !== null) {
      errors.push({ field: 'finalFileSha256', issue: 'Computed by the server for uploaded files; leave it out' });
    }
  }
  checkString(body, 'finalAssetUrl', { maxLength: 2048, pattern: HTTPS_URL_REGEX, trim: true }, errors);
  checkString(body, 'finalAssetKey', { minLength: 3, maxLength: 512, trim: true }, errors);
  if (typeof body.finalAssetKey === 'string') {
    const key = body.finalAssetKey.trim();
    if (key.includes('..')) {
      errors.push({ field: 'finalAssetKey', issue: 'Must not contain path traversal segments (..)' });
    } else if (key.length >= 3 && !ASSET_KEY_REGEX.test(key)) {
      errors.push({
        field: 'finalAssetKey',
        issue: 'Must be a relative key of "/"-separated [A-Za-z0-9._-] segments (no leading "/", "%", "\\", or empty segments)',
      });
    }
  }
  checkString(body, 'finalFileSha256', { nullable: true, pattern: SHA256_REGEX }, errors);
  throwIfErrors(errors);

  const deliverable = await deliverableService.submitOrderDeliverable(req.order.id, req.user.id, {
    watermarkPreviewUrl: body.watermarkPreviewUrl.trim(),
    finalImage,
    finalAssetUrl: typeof body.finalAssetUrl === 'string' ? body.finalAssetUrl.trim() : null,
    finalAssetKey: typeof body.finalAssetKey === 'string' ? body.finalAssetKey.trim() : null,
    finalFileSha256: body.finalFileSha256 ?? null,
  });
  return res.status(201).json(deliverable);
}

/** GET /api/orders/{id}/deliverable/file — the gated original bytes. */
export async function downloadOrderDeliverableFile(req, res) {
  const errors = [];
  const download = parseQueryBoolean(req.query?.download, 'download', errors) ?? false;
  throwIfErrors(errors);

  const file = await deliverableService.getDeliverableFile(req.order.id, req.user.id);
  const name = `crabink-order-${req.order.id.slice(0, 8)}-final.${file.ext}`;
  res.set({
    'Content-Type': file.mimeType,
    'Content-Length': String(file.bytes.length),
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${name}"`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  return res.status(200).end(file.bytes);
}

const FINAL_SOURCES = ['finalImage', 'finalAssetUrl', 'finalAssetKey'];

/** An http(s) address, or an uploaded watermarked preview of at most 1024px. */
function checkWatermarkPreview(body, errors) {
  const value = typeof body.watermarkPreviewUrl === 'string' ? body.watermarkPreviewUrl.trim() : null;
  if (value === null || value.length > MAX_IMAGE_SRC_LENGTH) return;
  if (HTTP_URL_REGEX.test(value)) return;
  if (!DATA_IMAGE_REGEX.test(value) || !isSafeImageSrc(value)) {
    errors.push({ field: 'watermarkPreviewUrl', issue: 'Must be an http(s) URL or a PNG, JPEG, WebP or GIF data:image URL' });
    return;
  }
  const size = dataImageDimensions(value);
  if (!size || Math.max(size.width, size.height) > MAX_SKETCH_PREVIEW_SIDE) {
    errors.push({
      field: 'watermarkPreviewUrl',
      issue: `An uploaded preview must be reduced-resolution, at most ${MAX_SKETCH_PREVIEW_SIDE}px on its longest side`,
    });
  }
}

export async function payOrderFinal(req, res) {
  const body = assertPlainObject(req.body);
  validatePaymentRequest(body);

  const result = await deliverableService.payOrderFinal(req.order.id, req.user.id, paymentFromBody(body));
  return res.status(200).json(result);
}
