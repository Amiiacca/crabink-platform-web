/**
 * Order, update, deliverable, payment, and dispute routes matching docs/openapi.json:
 *   GET   /api/orders
 *   POST  /api/orders
 *   GET   /api/orders/:id
 *   PATCH /api/orders/:id
 *   DELETE /api/orders/:id            (delete for the caller; client or artist)
 *   PUT   /api/orders/:id/archive     (archive for the caller; client or artist)
 *   DELETE /api/orders/:id/archive    (restore for the caller; client or artist)
 *   POST  /api/orders/:id/pay-deposit
 *   GET   /api/orders/:id/updates
 *   POST  /api/orders/:id/updates
 *   POST  /api/orders/:id/pay-final
 *   GET   /api/orders/:id/deliverable
 *   POST  /api/orders/:id/deliverable
 *   GET   /api/orders/:id/deliverable/file   (client or artist, only once COMPLETED)
 *   GET   /api/orders/:id/dispute
 *   POST  /api/orders/:id/dispute
 *   PATCH /api/orders/:id/dispute   (ADMIN)
 */

import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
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
router.delete('/:id', requireAuth, requireEitherParticipant, orderController.deleteOrder);
router.put('/:id/archive', requireAuth, requireEitherParticipant, orderController.archiveOrder);
router.delete('/:id/archive', requireAuth, requireEitherParticipant, orderController.unarchiveOrder);
router.post('/:id/pay-deposit', requireAuth, requireClientParticipant, orderController.payOrderDeposit);

router.get('/:id/updates', requireAuth, requireOrderReader, updateController.listOrderUpdates);
router.post('/:id/updates', requireAuth, requireEitherParticipant, updateController.createOrderUpdate);

router.post('/:id/pay-final', requireAuth, requireClientParticipant, deliverableController.payOrderFinal);
router.get('/:id/deliverable', requireAuth, requireOrderReader, deliverableController.getOrderDeliverable);
router.post('/:id/deliverable', requireAuth, requireArtistParticipant, deliverableController.submitOrderDeliverable);
// The private final file: participants only (no ADMIN), gated on final payment in the service.
router.get('/:id/deliverable/file', requireAuth, requireEitherParticipant, deliverableController.downloadOrderDeliverableFile);

router.get('/:id/dispute', requireAuth, requireOrderReader, disputeController.getOrderDisputes);
router.post('/:id/dispute', requireAuth, requireEitherParticipant, disputeController.openOrderDispute);
// ADMIN-only dispute review / resolution (ownership re-checked in the service transaction).
router.patch('/:id/dispute', requireAuth, requireRole('ADMIN'), disputeController.resolveOrderDispute);

export default router;
