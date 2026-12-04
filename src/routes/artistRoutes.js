/**
 * Artist routes matching docs/openapi.json:
 *   GET   /api/artists
 *   POST  /api/artists
 *   GET   /api/artists/:id
 *   PATCH /api/artists/:id
 *   GET   /api/artists/:id/tiers
 */

import { Router } from 'express';
import { optionalAuth, requireAuth, requireRole } from '../middleware/auth.js';
import { requireSelf } from '../middleware/bola.js';
import * as artistController from '../controllers/artistController.js';
import * as tierController from '../controllers/tierController.js';

const router = Router();

router.get('/', artistController.listArtists);
// Artist onboarding: open to buyers too; the service sets the role to BOTH or ARTIST.
router.post('/', requireAuth, requireRole('CLIENT', 'ARTIST'), artistController.createArtistProfile);
router.get('/:id', artistController.getArtistById);
router.patch('/:id', requireAuth, requireSelf({ param: 'id' }), artistController.updateArtistProfile);
router.get('/:id/tiers', optionalAuth, tierController.listArtistTiers);

export default router;
