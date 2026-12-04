/**
 * Saved payment method routes matching docs/openapi.json:
 *   GET    /api/payment-methods
 *   POST   /api/payment-methods
 *   DELETE /api/payment-methods/:id
 *
 * Signed-in CLIENT, ARTIST and BOTH accounts only (ADMIN → 403). Row-level
 * ownership is enforced in every statement with `user_id = req.user.id`.
 */

import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as paymentMethodController from '../controllers/paymentMethodController.js';

const router = Router();

router.use(requireAuth, requireRole('CLIENT', 'ARTIST'));
router.get('/', paymentMethodController.listPaymentMethods);
router.post('/', paymentMethodController.savePaymentMethod);
router.delete('/:id', paymentMethodController.deletePaymentMethod);

export default router;
