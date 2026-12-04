/**
 * Auth routes matching docs/openapi.json:
 *   POST /api/auth/register
 *   POST /api/auth/login
 *   POST /api/auth/logout
 *   GET  /api/auth/me
 *   PATCH /api/auth/me   (display name only; always the caller's own row)
 *   PATCH /api/auth/password (the caller's own password)
 */

import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import * as authController from '../controllers/authController.js';

const router = Router();

router.post('/register', authController.register);
router.post('/login', authController.login);
router.post('/logout', requireAuth, authController.logout);
router.get('/me', requireAuth, authController.me);
router.patch('/me', requireAuth, authController.updateMe);
router.patch('/password', requireAuth, authController.changePassword);

export default router;
