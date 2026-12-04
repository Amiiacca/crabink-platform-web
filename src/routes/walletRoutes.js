/**
 * Account funds routes matching docs/openapi.json:
 *   GET  /api/wallet               (CLIENT, ARTIST, BOTH)
 *   GET  /api/wallet/transactions  (CLIENT, ARTIST, BOTH)
 *   POST /api/wallet/top-ups       (CLIENT, BOTH; checked again in the service)
 *
 * ADMIN → 403. Every query is scoped with `user_id = req.user.id`.
 */

import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as walletController from '../controllers/walletController.js';

const router = Router();

router.use(requireAuth);
router.get('/', requireRole('CLIENT', 'ARTIST'), walletController.getWallet);
router.get('/transactions', requireRole('CLIENT', 'ARTIST'), walletController.listWalletTransactions);
router.post('/top-ups', requireRole('CLIENT'), walletController.topUpWallet);

export default router;
