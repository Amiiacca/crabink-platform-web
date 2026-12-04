/**
 * Admin routes matching docs/openapi.json:
 *   GET /api/admin/disputes  (ADMIN only — the Crab Court's review queue)
 *
 * Everyone else gets 403 (401 without a session). The service re-reads the
 * caller's role from the database as well.
 */

import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as adminController from '../controllers/adminController.js';

const router = Router();

router.use(requireAuth, requireRole('ADMIN'));

router.get('/disputes', adminController.listActiveDisputes);

export default router;
