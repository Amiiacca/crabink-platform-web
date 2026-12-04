/**
 * Strict contract validation helpers matching docs/openapi.json schemas.
 * All validation errors raise HttpError(422, 'VALIDATION_ERROR', ..., details).
 */

import { validationError } from '../middleware/errorHandler.js';

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const EMAIL_REGEX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const USERNAME_REGEX = /^[a-zA-Z0-9_.-]+$/;
export const HTTP_URI_REGEX = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
export const SHA256_REGEX = /^[0-9a-fA-F]{64}$/;
export const FIELD_KEY_REGEX = /^[a-zA-Z][a-zA-Z0-9_]{1,49}$/;

// Public sign-up always creates CLIENT accounts; ARTIST/BOTH come from artist onboarding.
export const PUBLIC_ROLES = new Set(['CLIENT']);
export const ORDER_STATUSES = new Set([
  'PENDING_DEPOSIT',
  'SKETCH_REVIEW',
  'IN_PROGRESS',
  'AWAITING_FINAL_PAYMENT',
  'COMPLETED',
  'DISPUTED',
  'CANCELLED',
]);
export const ORDER_ROLE_FILTERS = new Set(['client', 'artist', 'all']);
export const ORDER_ACTIONS = new Set(['APPROVE_SKETCH', 'CANCEL']);
export const ORDER_UPDATE_TYPES = new Set(['SKETCH', 'WIP_PROGRESS', 'BONUS_WIP', 'REVISION_NOTE']);
export const DISPUTE_REASONS = new Set([
  'MISSED_UPDATE_DEADLINE',
  'MISSED_COMPLETION_DEADLINE',
  'QUALITY_MISMATCH',
  'UNRESPONSIVE_PARTY',
  'SCOPE_CREEP',
  'UNAUTHORIZED_USE',
  'PAYMENT_ISSUE',
  'OTHER',
]);
export const INTAKE_FIELD_TYPES = new Set([
  'TEXT',
  'TEXTAREA',
  'SELECT',
  'MULTISELECT',
  'NUMBER',
  'BOOLEAN',
  'URL',
]);
export const DIMENSION_UNITS = new Set(['px', 'in', 'cm']);

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function assertPlainBody(body) {
  if (!isPlainObject(body)) {
    throw validationError([{ field: 'body', issue: 'Request body must be a JSON object' }]);
  }
  return body;
}

export function checkAllowedKeys(obj, allowedKeys, errors, prefix = '') {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      errors.push({
        field: prefix ? `${prefix}.${key}` : key,
        issue: 'Unknown field is not allowed',
      });
    }
  }
}

export function parseUuidParam(value, field = 'id') {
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
  const num = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(num)) {
    errors.push({ field, issue: 'Must be a valid integer' });
    return undefined;
  }
  if (min !== undefined && num < min) {
    errors.push({ field, issue: `Must be >= ${min}` });
    return undefined;
  }
  if (max !== undefined && num > max) {
    errors.push({ field, issue: `Must be <= ${max}` });
    return undefined;
  }
  return num;
}

export function parsePaginationQuery(query, errors) {
  const page = parseQueryInt(query.page, 'page', { min: 1, defaultValue: 1 }, errors);
  const limit = parseQueryInt(query.limit, 'limit', { min: 1, max: 100, defaultValue: 20 }, errors);
  return { page, limit };
}

export function checkString(
  val,
  field,
  { required = false, minLength, maxLength, pattern, patternIssue, nullable = false } = {},
  errors,
) {
  if (val === undefined) {
    if (required) errors.push({ field, issue: 'Field is required' });
    return;
  }
  if (val === null) {
    if (!nullable) errors.push({ field, issue: 'Must be a string' });
    return;
  }
  if (typeof val !== 'string') {
    errors.push({ field, issue: 'Must be a string' });
    return;
  }
  if (minLength !== undefined && val.length < minLength) {
    errors.push({ field, issue: `Must be at least ${minLength} characters` });
  }
  if (maxLength !== undefined && val.length > maxLength) {
    errors.push({ field, issue: `Must be at most ${maxLength} characters` });
  }
  if (pattern && !pattern.test(val)) {
    errors.push({ field, issue: patternIssue ?? 'Invalid format' });
  }
}

export function checkInteger(
  val,
  field,
  { required = false, min, max } = {},
  errors,
) {
  if (val === undefined) {
    if (required) errors.push({ field, issue: 'Field is required' });
    return;
  }
  if (typeof val !== 'number' || !Number.isInteger(val)) {
    errors.push({ field, issue: 'Must be an integer' });
    return;
  }
  if (min !== undefined && val < min) {
    errors.push({ field, issue: `Must be an integer >= ${min}` });
  }
  if (max !== undefined && val > max) {
    errors.push({ field, issue: `Must be an integer <= ${max}` });
  }
}

export function checkBoolean(val, field, { required = false } = {}, errors) {
  if (val === undefined) {
    if (required) errors.push({ field, issue: 'Field is required' });
    return;
  }
  if (typeof val !== 'boolean') {
    errors.push({ field, issue: 'Must be a boolean' });
  }
}

export function checkEnum(val, field, allowedSet, { required = false } = {}, errors) {
  if (val === undefined) {
    if (required) errors.push({ field, issue: 'Field is required' });
    return;
  }
  if (typeof val !== 'string' || !allowedSet.has(val)) {
    errors.push({ field, issue: `Must be one of: ${[...allowedSet].join(', ')}` });
  }
}

function validateStringArray(val, field, { maxItems, maxItemLength }, errors) {
  if (val === undefined) return;
  if (!Array.isArray(val)) {
    errors.push({ field, issue: 'Must be an array of strings' });
    return;
  }
  if (val.length > maxItems) {
    errors.push({ field, issue: `Must contain at most ${maxItems} items` });
    return;
  }
  val.forEach((item, idx) => {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > maxItemLength) {
      errors.push({
        field: `${field}[${idx}]`,
        issue: `Must be a non-empty string (<= ${maxItemLength} characters)`,
      });
    }
  });
}

export function validateShowcaseInput(showcase, errors, prefix = 'showcase') {
  if (showcase === undefined) return;
  if (!isPlainObject(showcase)) {
    errors.push({ field: prefix, issue: 'Must be an object' });
    return;
  }
  checkAllowedKeys(
    showcase,
    new Set(['mediums', 'tags', 'styleNotes', 'portfolioSamples', 'customIntakeFields', 'socialLinks']),
    errors,
    prefix,
  );

  validateStringArray(showcase.mediums, `${prefix}.mediums`, { maxItems: 20, maxItemLength: 60 }, errors);
  validateStringArray(showcase.tags, `${prefix}.tags`, { maxItems: 30, maxItemLength: 40 }, errors);

  if (showcase.styleNotes !== undefined) {
    if (!isPlainObject(showcase.styleNotes)) {
      errors.push({ field: `${prefix}.styleNotes`, issue: 'Must be an object' });
    } else {
      checkAllowedKeys(
        showcase.styleNotes,
        new Set(['summary', 'willDraw', 'wontDraw', 'workflowHighlights', 'toolsUsed']),
        errors,
        `${prefix}.styleNotes`,
      );
      checkString(showcase.styleNotes.summary, `${prefix}.styleNotes.summary`, { maxLength: 2000 }, errors);
      checkString(
        showcase.styleNotes.workflowHighlights,
        `${prefix}.styleNotes.workflowHighlights`,
        { maxLength: 1500 },
        errors,
      );
      validateStringArray(
        showcase.styleNotes.willDraw,
        `${prefix}.styleNotes.willDraw`,
        { maxItems: 30, maxItemLength: 80 },
        errors,
      );
      validateStringArray(
        showcase.styleNotes.wontDraw,
        `${prefix}.styleNotes.wontDraw`,
        { maxItems: 30, maxItemLength: 80 },
        errors,
      );
      validateStringArray(
        showcase.styleNotes.toolsUsed,
        `${prefix}.styleNotes.toolsUsed`,
        { maxItems: 20, maxItemLength: 60 },
        errors,
      );
    }
  }

  if (showcase.portfolioSamples !== undefined) {
    if (!Array.isArray(showcase.portfolioSamples)) {
      errors.push({ field: `${prefix}.portfolioSamples`, issue: 'Must be an array' });
    } else if (showcase.portfolioSamples.length > 50) {
      errors.push({ field: `${prefix}.portfolioSamples`, issue: 'Must contain at most 50 items' });
    } else {
      const sampleKeys = new Set([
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
      ]);
      showcase.portfolioSamples.forEach((sample, idx) => {
        const p = `${prefix}.portfolioSamples[${idx}]`;
        if (!isPlainObject(sample)) {
          errors.push({ field: p, issue: 'Must be an object' });
          return;
        }
        checkAllowedKeys(sample, sampleKeys, errors, p);
        checkString(sample.title, `${p}.title`, { required: true, minLength: 1, maxLength: 120 }, errors);
        checkString(sample.description, `${p}.description`, { maxLength: 1000 }, errors);
        checkString(
          sample.imageUrl,
          `${p}.imageUrl`,
          { required: true, pattern: HTTP_URI_REGEX, patternIssue: 'Must be a valid http(s) URI' },
          errors,
        );
        checkString(
          sample.thumbnailUrl,
          `${p}.thumbnailUrl`,
          { nullable: true, pattern: HTTP_URI_REGEX, patternIssue: 'Must be a valid http(s) URI' },
          errors,
        );
        checkString(sample.medium, `${p}.medium`, { required: true, minLength: 1, maxLength: 60 }, errors);
        validateStringArray(sample.tags, `${p}.tags`, { maxItems: 15, maxItemLength: 40 }, errors);
        checkInteger(sample.createdYear, `${p}.createdYear`, { min: 1970, max: 2100 }, errors);
        checkBoolean(sample.isFeatured, `${p}.isFeatured`, {}, errors);
        checkBoolean(sample.isNsfw, `${p}.isNsfw`, {}, errors);
        checkInteger(sample.displayOrder, `${p}.displayOrder`, { min: 0, max: 1000 }, errors);

        if (sample.dimensions !== undefined) {
          if (!isPlainObject(sample.dimensions)) {
            errors.push({ field: `${p}.dimensions`, issue: 'Must be an object' });
          } else {
            checkAllowedKeys(sample.dimensions, new Set(['width', 'height', 'unit']), errors, `${p}.dimensions`);
            if (
              sample.dimensions.width !== undefined
              && (typeof sample.dimensions.width !== 'number' || sample.dimensions.width < 1)
            ) {
              errors.push({ field: `${p}.dimensions.width`, issue: 'Must be a number >= 1' });
            }
            if (
              sample.dimensions.height !== undefined
              && (typeof sample.dimensions.height !== 'number' || sample.dimensions.height < 1)
            ) {
              errors.push({ field: `${p}.dimensions.height`, issue: 'Must be a number >= 1' });
            }
            checkEnum(sample.dimensions.unit, `${p}.dimensions.unit`, DIMENSION_UNITS, {}, errors);
          }
        }
      });
    }
  }

  if (showcase.customIntakeFields !== undefined) {
    if (!Array.isArray(showcase.customIntakeFields)) {
      errors.push({ field: `${prefix}.customIntakeFields`, issue: 'Must be an array' });
    } else if (showcase.customIntakeFields.length > 25) {
      errors.push({ field: `${prefix}.customIntakeFields`, issue: 'Must contain at most 25 items' });
    } else {
      const fieldKeys = new Set([
        'fieldKey',
        'label',
        'fieldType',
        'required',
        'placeholder',
        'helpText',
        'options',
        'maxLength',
      ]);
      const seenKeys = new Set();
      showcase.customIntakeFields.forEach((f, idx) => {
        const p = `${prefix}.customIntakeFields[${idx}]`;
        if (!isPlainObject(f)) {
          errors.push({ field: p, issue: 'Must be an object' });
          return;
        }
        checkAllowedKeys(f, fieldKeys, errors, p);
        checkString(
          f.fieldKey,
          `${p}.fieldKey`,
          {
            required: true,
            pattern: FIELD_KEY_REGEX,
            patternIssue: 'Must start with a letter and contain 2-50 alphanumeric/underscore chars',
          },
          errors,
        );
        if (typeof f.fieldKey === 'string') {
          if (seenKeys.has(f.fieldKey)) {
            errors.push({ field: `${p}.fieldKey`, issue: 'Duplicate fieldKey' });
          }
          seenKeys.add(f.fieldKey);
        }
        checkString(f.label, `${p}.label`, { required: true, minLength: 1, maxLength: 120 }, errors);
        checkEnum(f.fieldType, `${p}.fieldType`, INTAKE_FIELD_TYPES, { required: true }, errors);
        checkBoolean(f.required, `${p}.required`, {}, errors);
        checkString(f.placeholder, `${p}.placeholder`, { maxLength: 200 }, errors);
        checkString(f.helpText, `${p}.helpText`, { maxLength: 300 }, errors);
        validateStringArray(f.options, `${p}.options`, { maxItems: 30, maxItemLength: 100 }, errors);
        if (
          (f.fieldType === 'SELECT' || f.fieldType === 'MULTISELECT')
          && (!Array.isArray(f.options) || f.options.length < 2)
        ) {
          errors.push({ field: `${p}.options`, issue: 'SELECT/MULTISELECT fields require at least 2 options' });
        }
        checkInteger(f.maxLength, `${p}.maxLength`, { min: 1, max: 5000 }, errors);
      });
    }
  }

  if (showcase.socialLinks !== undefined) {
    if (!Array.isArray(showcase.socialLinks)) {
      errors.push({ field: `${prefix}.socialLinks`, issue: 'Must be an array' });
    } else if (showcase.socialLinks.length > 10) {
      errors.push({ field: `${prefix}.socialLinks`, issue: 'Must contain at most 10 items' });
    } else {
      showcase.socialLinks.forEach((link, idx) => {
        const p = `${prefix}.socialLinks[${idx}]`;
        if (!isPlainObject(link)) {
          errors.push({ field: p, issue: 'Must be an object' });
          return;
        }
        checkAllowedKeys(link, new Set(['platform', 'url']), errors, p);
        checkString(link.platform, `${p}.platform`, { required: true, minLength: 1, maxLength: 40 }, errors);
        checkString(
          link.url,
          `${p}.url`,
          { required: true, pattern: HTTP_URI_REGEX, patternIssue: 'Must be a valid http(s) URI' },
          errors,
        );
      });
    }
  }
}

export function throwIfErrors(errors) {
  if (errors.length > 0) {
    throw validationError(errors);
  }
}
