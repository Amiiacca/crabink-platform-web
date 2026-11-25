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
export const FIELD_KEY_REGEX = /^[a-zA-Z][a-zA-Z0-9_]{1,49}$/;

export const PUBLIC_REGISTRATION_ROLES = new Set(['CLIENT', 'ARTIST', 'BOTH']);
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
        checkString(sample, 'imageUrl', { required: true, pattern: HTTP_URL_REGEX, trim: true }, errors, p);
        checkString(sample, 'thumbnailUrl', { nullable: true, pattern: HTTP_URL_REGEX, trim: true }, errors, p);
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
