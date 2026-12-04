/**
 * Thin Auth Controller — strictly matches docs/openapi.json (/api/auth/*).
 */

import { clearSessionCookie, setSessionCookie } from '../middleware/auth.js';
import * as authService from '../services/authService.js';
import { serializeUser } from '../services/serializers.js';
import {
  EMAIL_REGEX,
  PUBLIC_REGISTRATION_ROLES,
  USERNAME_REGEX,
  assertPlainObject,
  checkAllowedKeys,
  checkString,
  throwIfErrors,
} from './validators.js';

export async function register(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['email', 'username', 'displayName', 'password', 'role'], errors);
  checkString(body, 'email', { required: true, maxLength: 255, pattern: EMAIL_REGEX, trim: true }, errors);
  checkString(body, 'username', { required: true, minLength: 3, maxLength: 50, pattern: USERNAME_REGEX, trim: true }, errors);
  checkString(body, 'displayName', { required: true, minLength: 1, maxLength: 100, trim: true }, errors);
  checkString(body, 'password', { required: true, minLength: 12, maxLength: 128 }, errors);
  checkString(body, 'role', { enumSet: PUBLIC_REGISTRATION_ROLES }, errors);
  throwIfErrors(errors);

  const user = await authService.registerUser(body);
  setSessionCookie(res, user.id);
  return res.status(201).json({ user });
}

export async function login(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['email', 'password'], errors);
  checkString(body, 'email', { required: true, maxLength: 255, pattern: EMAIL_REGEX, trim: true }, errors);
  checkString(body, 'password', { required: true, minLength: 1, maxLength: 128 }, errors);
  throwIfErrors(errors);

  const user = await authService.loginUser(body);
  setSessionCookie(res, user.id);
  return res.status(200).json({ user });
}

export async function logout(_req, res) {
  clearSessionCookie(res);
  return res.status(204).send();
}

export async function me(req, res) {
  return res.status(200).json({ user: serializeUser(req.user) });
}

/**
 * PATCH /api/auth/me: only the display name can change, and only on the
 * caller's own row (req.user.id). username and email are read-only, so they are
 * rejected as unknown fields.
 */
/** bcrypt only reads 72 bytes, so the contract caps new passwords there (UTF-8). */
export const MAX_PASSWORD_BYTES = 72;

/**
 * PATCH /api/auth/password: always the caller's own row (req.user.id). 204 on
 * success, with the session cookie left as it is.
 */
export async function changePassword(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['currentPassword', 'newPassword'], errors);
  checkString(body, 'currentPassword', { required: true, minLength: 1, maxLength: 128 }, errors);
  checkString(body, 'newPassword', { required: true, minLength: 12 }, errors);
  if (typeof body.newPassword === 'string' && Buffer.byteLength(body.newPassword, 'utf8') > MAX_PASSWORD_BYTES) {
    errors.push({ field: 'newPassword', issue: `Must be at most ${MAX_PASSWORD_BYTES} bytes (UTF-8)` });
  }
  throwIfErrors(errors);

  await authService.changePassword(req.user.id, {
    currentPassword: body.currentPassword,
    newPassword: body.newPassword,
  });
  return res.status(204).send();
}

export async function updateMe(req, res) {
  const body = assertPlainObject(req.body);
  const errors = [];

  checkAllowedKeys(body, ['displayName'], errors);
  checkString(body, 'displayName', { required: true, minLength: 1, maxLength: 100, trim: true }, errors);
  throwIfErrors(errors);

  const user = await authService.updateDisplayName(req.user.id, body.displayName.trim());
  return res.status(200).json({ user });
}
