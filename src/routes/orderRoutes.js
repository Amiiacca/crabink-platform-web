/**
 * Order, update, deliverable, payment, and dispute routes matching docs/openapi.json:
 *   GET   /api/orders
 *   POST  /api/orders
 *   GET   /api/orders/:id
 *   PATCH /api/orders/:id
 *   POST  /api/orders/:id/pay-deposit
 *   GET   /api/orders/:id/updates
 *   POST  /api/orders/:id/updates
 *   POST  /api/orders/:id/pay-final
 *   GET   /api/orders/:id/deliverable
 *   POST  /api/orders/:id/deliverable
 *   GET   /api/orders/:id/dispute
 *   POST  /api/orders/:id/dispute
 */

import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { requireOrderParticipant } from '../middleware/bola.js';
import * as orderController from '../controllers/orderController.js';
import * as updateController from '../controllers/updateController.js';
import * as deliverableController from '../controllers/deliverableController.js';
import * as disputeController from '../controllers/disputeController.js';

const router = Router();

const requireEitherParticipant = requireOrderParticipant({ as: ['client', 'artist'] });
const requireClientParticipant = requireOrderParticipant({ as: ['client'] });
const requireArtistParticipant = requireOrderParticipant({ as: ['artist'] });
// Read-only: order client, artist, or ADMIN (docs/openapi.json). GET routes only.
const requireOrderReader = requireOrderParticipant({ as: ['client', 'artist'], allowAdmin: true });

router.get('/', requireAuth, orderController.listOrders);
router.post('/', requireAuth, orderController.createOrder);

router.get('/:id', requireAuth, requireOrderReader, orderController.getOrderById);
router.patch('/:id', requireAuth, requireEitherParticipant, orderController.transitionOrder);
router.post('/:id/pay-deposit', requireAuth, requireClientParticipant, orderController.payOrderDeposit);

router.get('/:id/updates', requireAuth, requireOrderReader, updateController.listOrderUpdates);
router.post('/:id/updates', requireAuth, requireEitherParticipant, updateController.createOrderUpdate);

router.post('/:id/pay-final', requireAuth, requireClientParticipant, deliverableController.payOrderFinal);
router.get('/:id/deliverable', requireAuth, requireOrderReader, deliverableController.getOrderDeliverable);
router.post('/:id/deliverable', requireAuth, requireArtistParticipant, deliverableController.submitOrderDeliverable);

router.get('/:id/dispute', requireAuth, requireOrderReader, disputeController.getOrderDisputes);
router.post('/:id/dispute', requireAuth, requireEitherParticipant, disputeController.openOrderDispute);

export default router;
