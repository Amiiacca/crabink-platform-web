/**
 * Commission tier routes matching docs/openapi.json:
 *   GET   /api/tiers
 *   POST  /api/tiers
 *   PATCH /api/tiers/:id
 */

import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { requireTierOwner } from '../middleware/bola.js';
import * as tierController from '../controllers/tierController.js';

const router = Router();

router.get('/', tierController.listTiers);
router.post('/', requireAuth, requireRole('ARTIST'), tierController.createTier);
router.patch('/:id', requireAuth, requireTierOwner({ param: 'id' }), tierController.updateTier);

export default router;
