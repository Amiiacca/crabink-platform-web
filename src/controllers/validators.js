/**
 * Zero-dependency request validators strictly matching docs/openapi.json schemas.
 * Enforces `additionalProperties: false`, types, bounds, formats, and enums,
 * raising 422 VALIDATION_ERROR on any mismatch.
 */

import { validationError } from '../middleware/errorHandler.js';

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const EMAIL_REGEX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const USERNAME_REGEX = /^[a-zA-Z0-9_.-]+$/;
export const HTTP_URL_REGEX = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
export const SHA256_REGEX = /^[0-9a-fA-F]{64}$/;

// Portfolio images (docs/openapi.json PortfolioSample.imageUrl): an http(s) URL or an
// uploaded raster image as a base64 data URL. SVG (scriptable), HTML and every other
// scheme stay rejected. The decoded bytes must start with the declared type's signature.
export const MAX_IMAGE_SRC_LENGTH = 300000;
export const DATA_IMAGE_REGEX = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
const IMAGE_SIGNATURES = {
  png: (b) => b.length >= 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a,
  jpeg: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  gif: (b) => b.length >= 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6)),
  webp: (b) => b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};

/** True for an http(s) URL, or a data:image/(png|jpeg|webp|gif) URL whose bytes match its type. */
export function isSafeImageSrc(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IMAGE_SRC_LENGTH) return false;
  if (HTTP_URL_REGEX.test(value)) return true;
  const match = DATA_IMAGE_REGEX.exec(value);
  if (!match) return false;
  const head = Buffer.from(match[2].slice(0, 32), 'base64');
  return IMAGE_SIGNATURES[match[1]](head);
}

/** Pushes a 422 detail unless obj[field] is a safe image source (see isSafeImageSrc). */
export function checkImageSrc(obj, field, { required = false, nullable = false }, errors, prefix = '') {
  const fullField = prefix ? `${prefix}.${field}` : field;
  const val = obj[field];
  if (val === undefined) {
    if (required) errors.push({ field: fullField, issue: 'Is required' });
    return;
  }
  if (val === null) {
    if (!nullable) errors.push({ field: fullField, issue: 'Must not be null' });
    return;
  }
  if (typeof val !== 'string') {
    errors.push({ field: fullField, issue: 'Must be a string' });
    return;
  }
  if (val.length > MAX_IMAGE_SRC_LENGTH) {
    errors.push({ field: fullField, issue: `Must be at most ${MAX_IMAGE_SRC_LENGTH} character(s)` });
    return;
  }
  if (!isSafeImageSrc(val.trim())) {
    errors.push({ field: fullField, issue: 'Must be an http(s) URL or a PNG, JPEG, WebP or GIF data:image URL' });
  }
}

/**
 * Pixel size of an uploaded data:image URL, read from the file header only
 * (PNG IHDR, GIF screen descriptor, JPEG SOFn, WebP VP8/VP8L/VP8X).
 * Returns null when the size cannot be read.
 *
 * @param {string} value  a data:image URL
 * @returns {{ width: number, height: number } | null}
 */
export function dataImageDimensions(value) {
  const match = DATA_IMAGE_REGEX.exec(value ?? '');
  if (!match) return null;
  const b = Buffer.from(match[2], 'base64');
  try {
    switch (match[1]) {
      case 'png':
        return b.length >= 24 && b.toString('latin1', 12, 16) === 'IHDR'
          ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
          : null;
      case 'gif':
        return b.length >= 10 ? { width: b.readUInt16LE(6), height: b.readUInt16LE(8) } : null;
      case 'webp': {
        const chunk = b.toString('latin1', 12, 16);
        if (chunk === 'VP8 ' && b.length >= 30) {
          return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
        }
        if (chunk === 'VP8L' && b.length >= 25) {
          const bits = b.readUInt32LE(21);
          return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
        }
        if (chunk === 'VP8X' && b.length >= 30) {
          return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
        }
        return null;
      }
      case 'jpeg': {
        let i = 2;
        while (i + 9 < b.length) {
          if (b[i] !== 0xff) return null;
          const marker = b[i + 1];
          if (marker === 0xff) { i += 1; continue; } // fill byte
          const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
          if (isSof) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
          i += 2 + b.readUInt16BE(i + 2);
        }
        return null;
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

// Uploaded final artwork (docs/openapi.json CreateDeliverableRequest.finalImage).
export const MAX_FINAL_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_FINAL_IMAGE_CHARS = 11184844; // base64 of 8 MiB plus the data: prefix

/**
 * Decodes a data:image URL whose bytes match its declared type and whose size is
 * at most `maxBytes`. Returns { ext, mimeType, bytes, width, height } or null.
 */
export function decodeDataImage(value, maxBytes) {
  const match = DATA_IMAGE_REGEX.exec(value ?? '');
  if (!match) return null;
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length === 0 || bytes.length > maxBytes) return null;
  if (!IMAGE_SIGNATURES[match[1]](bytes)) return null;
  const size = dataImageDimensions(value);
  if (!size || size.width < 1 || size.height < 1 || size.width > 65535 || size.height > 65535) return null;
  return { ext: match[1] === 'jpeg' ? 'jpg' : match[1], mimeType: `image/${match[1]}`, bytes, ...size };
}

// Revision notes carry up to 5 reference pictures (docs/openapi.json ReferenceImageSrc).
export const MAX_REFERENCE_IMAGES = 5;
export const HTTPS_URL_REGEX = /^https:\/\/[^\s/$.?#].[^\s]*$/i;
// Uploaded SKETCH previews must be reduced-resolution (longest side, in pixels).
export const MAX_SKETCH_PREVIEW_SIDE = 1024;

/** Pushes 422 details unless obj[field] is an array of at most 5 https:// or data:image sources. */
export function checkReferenceImages(obj, field, errors) {
  const val = obj[field];
  if (val === undefined) return;
  if (!Array.isArray(val)) {
    errors.push({ field, issue: 'Must be an array' });
    return;
  }
  if (val.length > MAX_REFERENCE_IMAGES) {
    errors.push({ field, issue: `Must contain at most ${MAX_REFERENCE_IMAGES} item(s)` });
    return;
  }
  val.forEach((item, i) => {
    const at = `${field}[${i}]`;
    if (typeof item !== 'string') errors.push({ field: at, issue: 'Must be a string' });
    else if (item.length > MAX_IMAGE_SRC_LENGTH) {
      errors.push({ field: at, issue: `Must be at most ${MAX_IMAGE_SRC_LENGTH} character(s)` });
    } else if (!(HTTPS_URL_REGEX.test(item) || (DATA_IMAGE_REGEX.test(item) && isSafeImageSrc(item)))) {
      errors.push({ field: at, issue: 'Must be an https:// URL or a PNG, JPEG, WebP or GIF data:image URL' });
    }
  });
}
export const FIELD_KEY_REGEX = /^[a-zA-Z][a-zA-Z0-9_]{1,49}$/;
// Relative storage key: "/"-separated [A-Za-z0-9._-] segments. No leading "/",
// empty segments, "%", "\", or whitespace (docs/openapi.json CreateDeliverableRequest).
export const ASSET_KEY_REGEX = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+)*$/;

// Public sign-up always creates CLIENT accounts; ARTIST/BOTH come from artist onboarding.
export const PUBLIC_REGISTRATION_ROLES = new Set(['CLIENT']);
export const ORDER_STATUSES = new Set([
  'PENDING_DEPOSIT',
  'SKETCH_REVIEW',
  'IN_PROGRESS',
  'AWAITING_FINAL_PAYMENT',
  'COMPLETED',
  'DISPUTED',
  'CANCELLED',
]);
export const ORDER_UPDATE_TYPES = new Set([
  'SKETCH',
  'WIP_PROGRESS',
  'BONUS_WIP',
  'REVISION_NOTE',
]);
export const ORDER_TRANSITION_ACTIONS = new Set(['APPROVE_SKETCH', 'CANCEL']);
export const DISPUTE_RESOLUTION_ACTIONS = new Set([
  'UNDER_REVIEW',
  'RESOLVED_REFUND',
  'RESOLVED_PARTIAL_REFUND',
  'RESOLVED_RELEASE_TO_ARTIST',
  'DISMISSED',
]);
export const DISPUTE_REASON_CODES = new Set([
  'MISSED_UPDATE_DEADLINE',
  'MISSED_COMPLETION_DEADLINE',
  'QUALITY_MISMATCH',
  'UNRESPONSIVE_PARTY',
  'SCOPE_CREEP',
  'UNAUTHORIZED_USE',
  'PAYMENT_ISSUE',
  'OTHER',
]);
const INTAKE_FIELD_TYPES = new Set([
  'TEXT',
  'TEXTAREA',
  'SELECT',
  'MULTISELECT',
  'NUMBER',
  'BOOLEAN',
  'URL',
]);
const DIMENSION_UNITS = new Set(['px', 'in', 'cm']);

export function assertPlainObject(value, field = 'body') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError([{ field, issue: 'Must be a JSON object' }]);
  }
  return value;
}

export function checkAllowedKeys(obj, allowedKeys, errors, prefix = '') {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push({
        field: prefix ? `${prefix}.${key}` : key,
        issue: 'Unknown field',
      });
    }
  }
}

export function parseUuid(value, field = 'id') {
  if (typeof value !== 'string' || !UUID_REGEX.test(value)) {
    throw validationError([{ field, issue: 'Must be a valid UUID' }]);
  }
  return value.toLowerCase();
}

export function parseQueryBoolean(raw, field, errors) {
  if (raw === undefined) return undefined;
  if (raw === 'true' || raw === true) return true;
  if (raw === 'false' || raw === false) return false;
  errors.push({ field, issue: 'Must be a boolean (true or false)' });
  return undefined;
}

export function parseQueryInt(raw, field, { min, max, defaultValue }, errors) {
  if (raw === undefined || raw === '') return defaultValue;
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) {
    errors.push({ field, issue: 'Must be an integer' });
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) {
    errors.push({ field, issue: 'Must be a valid integer' });
    return undefined;
  }
  if (min !== undefined && parsed < min) {
    errors.push({ field, issue: `Must be an integer >= ${min}` });
    return undefined;
  }
  if (max !== undefined && parsed > max) {
    errors.push({ field, issue: `Must be an integer <= ${max}` });
    return undefined;
  }
  return parsed;
}

export function parsePaginationQuery(query, errors) {
  const page = parseQueryInt(query.page, 'page', { min: 1, defaultValue: 1 }, errors);
  const limit = parseQueryInt(query.limit, 'limit', { min: 1, max: 100, defaultValue: 20 }, errors);
  return { page: page ?? 1, limit: limit ?? 20 };
}

export function checkString(
  obj,
  field,
  { required = false, nullable = false, minLength, maxLength, pattern, trim = false, enumSet },
  errors,
  prefix = '',
) {
  const fullField = prefix ? `${prefix}.${field}` : field;
  const val = obj[field];

  if (val === undefined) {
    if (required) errors.push({ field: fullField, issue: 'Is required' });
    return;
  }
  if (val === null) {
    if (!nullable) errors.push({ field: fullField, issue: 'Must not be null' });
    return;
  }
  if (typeof val !== 'string') {
    errors.push({ field: fullField, issue: 'Must be a string' });
    return;
  }
  const target = trim ? val.trim() : val;
  if (minLength !== undefined && target.length < minLength) {
    errors.push({ field: fullField, issue: `Must be at least ${minLength} character(s)` });
  }
  if (maxLength !== undefined && target.length > maxLength) {
    errors.push({ field: fullField, issue: `Must be at most ${maxLength} character(s)` });
  }
  if (pattern && !pattern.test(target)) {
    errors.push({ field: fullField, issue: 'Invalid format' });
  }
  if (enumSet && !enumSet.has(target)) {
    errors.push({ field: fullField, issue: `Must be one of: ${[...enumSet].join(', ')}` });
  }
}

export function checkInteger(
  obj,
  field,
  { required = false, min, max },
  errors,
  prefix = '',
) {
  const fullField = prefix ? `${prefix}.${field}` : field;
  const val = obj[field];

  if (val === undefined) {
    if (required) errors.push({ field: fullField, issue: 'Is required' });
    return;
  }
  if (typeof val !== 'number' || !Number.isInteger(val)) {
    errors.push({ field: fullField, issue: 'Must be an integer' });
    return;
  }
  if (min !== undefined && val < min) {
    errors.push({ field: fullField, issue: `Must be an integer >= ${min}` });
  }
  if (max !== undefined && val > max) {
    errors.push({ field: fullField, issue: `Must be an integer <= ${max}` });
  }
}

export function checkBoolean(obj, field, { required = false }, errors, prefix = '') {
  const fullField = prefix ? `${prefix}.${field}` : field;
  const val = obj[field];
  if (val === undefined) {
    if (required) errors.push({ field: fullField, issue: 'Is required' });
    return;
  }
  if (typeof val !== 'boolean') {
    errors.push({ field: fullField, issue: 'Must be a boolean' });
  }
}

function checkStringArray(val, field, { maxItems, maxItemLength }, errors) {
  if (!Array.isArray(val)) {
    errors.push({ field, issue: 'Must be an array of strings' });
    return;
  }
  if (val.length > maxItems) {
    errors.push({ field, issue: `Must contain at most ${maxItems} items` });
  }
  val.forEach((item, idx) => {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > maxItemLength) {
      errors.push({
        field: `${field}[${idx}]`,
        issue: `Must be a non-empty string (<= ${maxItemLength} chars)`,
      });
    }
  });
}

export function validateShowcaseInput(showcase, errors, prefix = 'showcase') {
  if (!showcase || typeof showcase !== 'object' || Array.isArray(showcase)) {
    errors.push({ field: prefix, issue: 'Must be an object' });
    return;
  }

  checkAllowedKeys(
    showcase,
    ['mediums', 'tags', 'styleNotes', 'portfolioSamples', 'customIntakeFields', 'socialLinks'],
    errors,
    prefix,
  );

  if (showcase.mediums !== undefined) {
    checkStringArray(showcase.mediums, `${prefix}.mediums`, { maxItems: 20, maxItemLength: 60 }, errors);
  }
  if (showcase.tags !== undefined) {
    checkStringArray(showcase.tags, `${prefix}.tags`, { maxItems: 30, maxItemLength: 40 }, errors);
  }

  if (showcase.styleNotes !== undefined) {
    const sn = showcase.styleNotes;
    const snPrefix = `${prefix}.styleNotes`;
    if (!sn || typeof sn !== 'object' || Array.isArray(sn)) {
      errors.push({ field: snPrefix, issue: 'Must be an object' });
    } else {
      checkAllowedKeys(sn, ['summary', 'willDraw', 'wontDraw', 'workflowHighlights', 'toolsUsed'], errors, snPrefix);
      checkString(sn, 'summary', { maxLength: 2000 }, errors, snPrefix);
      checkString(sn, 'workflowHighlights', { maxLength: 1500 }, errors, snPrefix);
      if (sn.willDraw !== undefined) {
        checkStringArray(sn.willDraw, `${snPrefix}.willDraw`, { maxItems: 30, maxItemLength: 80 }, errors);
      }
      if (sn.wontDraw !== undefined) {
        checkStringArray(sn.wontDraw, `${snPrefix}.wontDraw`, { maxItems: 30, maxItemLength: 80 }, errors);
      }
      if (sn.toolsUsed !== undefined) {
        checkStringArray(sn.toolsUsed, `${snPrefix}.toolsUsed`, { maxItems: 20, maxItemLength: 60 }, errors);
      }
    }
  }

  if (showcase.portfolioSamples !== undefined) {
    const arr = showcase.portfolioSamples;
    const arrField = `${prefix}.portfolioSamples`;
    if (!Array.isArray(arr)) {
      errors.push({ field: arrField, issue: 'Must be an array' });
    } else {
      if (arr.length > 50) errors.push({ field: arrField, issue: 'Must contain at most 50 samples' });
      arr.forEach((sample, i) => {
        const p = `${arrField}[${i}]`;
        if (!sample || typeof sample !== 'object' || Array.isArray(sample)) {
          errors.push({ field: p, issue: 'Must be an object' });
          return;
        }
        checkAllowedKeys(
          sample,
          [
            '_id',
            'title',
            'description',
            'imageUrl',
            'thumbnailUrl',
            'medium',
            'tags',
            'createdYear',
            'dimensions',
            'isFeatured',
            'isNsfw',
            'displayOrder',
          ],
          errors,
          p,
        );
        checkString(sample, 'title', { required: true, minLength: 1, maxLength: 120, trim: true }, errors, p);
        checkString(sample, 'description', { maxLength: 1000 }, errors, p);
        checkImageSrc(sample, 'imageUrl', { required: true }, errors, p);
        checkImageSrc(sample, 'thumbnailUrl', { nullable: true }, errors, p);
        checkString(sample, 'medium', { required: true, minLength: 1, maxLength: 60, trim: true }, errors, p);
        if (sample.tags !== undefined) {
          checkStringArray(sample.tags, `${p}.tags`, { maxItems: 15, maxItemLength: 40 }, errors);
        }
        checkInteger(sample, 'createdYear', { min: 1970, max: 2100 }, errors, p);
        checkBoolean(sample, 'isFeatured', {}, errors, p);
        checkBoolean(sample, 'isNsfw', {}, errors, p);
        checkInteger(sample, 'displayOrder', { min: 0, max: 1000 }, errors, p);
        if (sample.dimensions !== undefined) {
          const d = sample.dimensions;
          const dp = `${p}.dimensions`;
          if (!d || typeof d !== 'object' || Array.isArray(d)) {
            errors.push({ field: dp, issue: 'Must be an object' });
          } else {
            checkAllowedKeys(d, ['width', 'height', 'unit'], errors, dp);
            if (d.width !== undefined && (typeof d.width !== 'number' || d.width < 1)) {
              errors.push({ field: `${dp}.width`, issue: 'Must be a number >= 1' });
            }
            if (d.height !== undefined && (typeof d.height !== 'number' || d.height < 1)) {
              errors.push({ field: `${dp}.height`, issue: 'Must be a number >= 1' });
            }
            checkString(d, 'unit', { enumSet: DIMENSION_UNITS }, errors, dp);
          }
        }
      });
    }
  }

  if (showcase.customIntakeFields !== undefined) {
    const arr = showcase.customIntakeFields;
    const arrField = `${prefix}.customIntakeFields`;
    if (!Array.isArray(arr)) {
      errors.push({ field: arrField, issue: 'Must be an array' });
    } else {
      if (arr.length > 25) errors.push({ field: arrField, issue: 'Must contain at most 25 fields' });
      const seenKeys = new Set();
      arr.forEach((f, i) => {
        const p = `${arrField}[${i}]`;
        if (!f || typeof f !== 'object' || Array.isArray(f)) {
          errors.push({ field: p, issue: 'Must be an object' });
          return;
        }
        checkAllowedKeys(
          f,
          ['fieldKey', 'label', 'fieldType', 'required', 'placeholder', 'helpText', 'options', 'maxLength'],
          errors,
          p,
        );
        checkString(f, 'fieldKey', { required: true, pattern: FIELD_KEY_REGEX }, errors, p);
        if (typeof f.fieldKey === 'string') {
          if (seenKeys.has(f.fieldKey)) {
            errors.push({ field: `${p}.fieldKey`, issue: 'Duplicate fieldKey' });
          }
          seenKeys.add(f.fieldKey);
        }
        checkString(f, 'label', { required: true, minLength: 1, maxLength: 120, trim: true }, errors, p);
        checkString(f, 'fieldType', { required: true, enumSet: INTAKE_FIELD_TYPES }, errors, p);
        checkBoolean(f, 'required', {}, errors, p);
        checkString(f, 'placeholder', { maxLength: 200 }, errors, p);
        checkString(f, 'helpText', { maxLength: 300 }, errors, p);
        checkInteger(f, 'maxLength', { min: 1, max: 5000 }, errors, p);
        if (f.options !== undefined) {
          checkStringArray(f.options, `${p}.options`, { maxItems: 30, maxItemLength: 100 }, errors);
        }
        if ((f.fieldType === 'SELECT' || f.fieldType === 'MULTISELECT') && (!Array.isArray(f.options) || f.options.length < 2)) {
          errors.push({ field: `${p}.options`, issue: 'Must provide at least 2 options for SELECT/MULTISELECT' });
        }
      });
    }
  }

  if (showcase.socialLinks !== undefined) {
    const arr = showcase.socialLinks;
    const arrField = `${prefix}.socialLinks`;
    if (!Array.isArray(arr)) {
      errors.push({ field: arrField, issue: 'Must be an array' });
    } else {
      if (arr.length > 10) errors.push({ field: arrField, issue: 'Must contain at most 10 links' });
      arr.forEach((link, i) => {
        const p = `${arrField}[${i}]`;
        if (!link || typeof link !== 'object' || Array.isArray(link)) {
          errors.push({ field: p, issue: 'Must be an object' });
          return;
        }
        checkAllowedKeys(link, ['platform', 'url'], errors, p);
        checkString(link, 'platform', { required: true, minLength: 1, maxLength: 40, trim: true }, errors, p);
        checkString(link, 'url', { required: true, pattern: HTTP_URL_REGEX, trim: true }, errors, p);
      });
    }
  }
}

export function throwIfErrors(errors) {
  if (errors.length > 0) {
    throw validationError(errors);
  }
}

// ---------------------------------------------------------------------------
// Card data safety (saved payment methods + checkout). The API never accepts,
// stores or returns a full card number (PAN) or a security code (CVV/CVC).
// ---------------------------------------------------------------------------

export const CARD_TYPES = new Set(['CREDIT', 'DEBIT']);
export const CARD_BRANDS = new Set(['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER', 'OTHER']);
export const LAST4_REGEX = /^[0-9]{4}$/;
export const CARDHOLDER_NAME_REGEX = /^[\p{L}][\p{L} .'-]*$/u;

/** Luhn (mod 10) checksum over a string of digits. */
export function passesLuhn(digits) {
  if (typeof digits !== 'string' || !/^[0-9]+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * True when `text` holds something that looks like a real card number: a run of
 * 13–19 digits (single spaces or hyphens allowed between groups) that passes
 * Luhn. Longer digit runs are not card numbers and are not sliced up.
 */
export function containsCardNumber(text) {
  if (typeof text !== 'string') return false;
  for (const match of text.matchAll(/[0-9](?:[ -]?[0-9])*/g)) {
    const digits = match[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) return true;
  }
  return false;
}

// Compared after lower-casing and dropping everything but letters and digits,
// so card_number, Card-Number and cardNumber are all caught.
const SENSITIVE_CARD_KEYS = new Set([
  'cardnumber', 'number', 'pan', 'primaryaccountnumber', 'accountnumber', 'ccnumber',
  'creditcardnumber', 'debitcardnumber', 'card', 'cardno', 'ccnum',
  'cvv', 'cvv2', 'cvc', 'cvc2', 'cid', 'csc', 'securitycode', 'cardsecuritycode',
  'cardverificationvalue', 'cardverificationcode',
]);
const normalizeKey = (key) => key.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Walks the whole body and throws 422 if any key names raw card data or any
 * string value contains a Luhn-valid card number. Runs before other checks so
 * nothing card-like is ever passed on to a query.
 */
export function rejectCardData(body) {
  const errors = [];
  const walk = (value, path, depth) => {
    if (depth > 20) return;
    if (typeof value === 'string') {
      if (containsCardNumber(value)) errors.push({ field: path || 'body', issue: 'Must not contain a card number' });
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      const childPath = Array.isArray(value) ? `${path}[${key}]` : (path ? `${path}.${key}` : key);
      if (!Array.isArray(value) && SENSITIVE_CARD_KEYS.has(normalizeKey(key))) {
        errors.push({ field: childPath, issue: 'Card numbers and security codes are never accepted' });
        continue;
      }
      walk(child, childPath, depth + 1);
    }
  };
  walk(body, '', 0);
  throwIfErrors(errors);
}

/** True once the last day of expMonth/expYear (UTC) has passed. */
export function isCardExpired(expMonth, expYear, now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  return expYear < year || (expYear === year && expMonth < month);
}

/** PaymentRequest (pay-deposit / pay-final): card data is rejected first. */
export function validatePaymentRequest(body) {
  rejectCardData(body);
  const errors = [];
  checkAllowedKeys(body, ['paymentReference', 'idempotencyKey', 'savedPaymentMethodId', 'paymentSource'], errors);
  checkString(body, 'paymentReference', { required: true, minLength: 4, maxLength: 128, trim: true }, errors);
  checkString(body, 'idempotencyKey', { minLength: 8, maxLength: 128, trim: true }, errors);
  checkString(body, 'savedPaymentMethodId', { pattern: UUID_REGEX }, errors);
  checkString(body, 'paymentSource', { enumSet: PAYMENT_SOURCES }, errors);
  if (body.paymentSource === 'ACCOUNT_FUNDS' && body.savedPaymentMethodId !== undefined) {
    errors.push({ field: 'savedPaymentMethodId', issue: 'Not allowed when paying with account funds' });
  }
  throwIfErrors(errors);
}

export const PAYMENT_SOURCES = new Set(['CARD', 'ACCOUNT_FUNDS']);

/** The validated payment, normalized for the services. */
export function paymentFromBody(body) {
  return {
    source: body.paymentSource ?? 'CARD',
    paymentReference: body.paymentReference.trim(),
    savedPaymentMethodId: body.savedPaymentMethodId,
  };
}
