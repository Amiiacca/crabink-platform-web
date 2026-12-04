/**
 * Root API router mounting all contract-defined CrabInk routes under /api.
 */

import { Router } from 'express';
import authRoutes from './authRoutes.js';
import artistRoutes from './artistRoutes.js';
import tierRoutes from './tierRoutes.js';
import orderRoutes from './orderRoutes.js';
import paymentMethodRoutes from './paymentMethodRoutes.js';
import walletRoutes from './walletRoutes.js';
import adminRoutes from './adminRoutes.js';

const apiRouter = Router();

apiRouter.use('/auth', authRoutes);
apiRouter.use('/artists', artistRoutes);
apiRouter.use('/tiers', tierRoutes);
apiRouter.use('/orders', orderRoutes);
apiRouter.use('/payment-methods', paymentMethodRoutes);
apiRouter.use('/wallet', walletRoutes);
apiRouter.use('/admin', adminRoutes);

export default apiRouter;
