/**
 * Root API router mounting all contract-defined CrabInk routes under /api.
 */

import { Router } from 'express';
import authRoutes from './authRoutes.js';
import artistRoutes from './artistRoutes.js';
import tierRoutes from './tierRoutes.js';
import orderRoutes from './orderRoutes.js';

const apiRouter = Router();

apiRouter.use('/auth', authRoutes);
apiRouter.use('/artists', artistRoutes);
apiRouter.use('/tiers', tierRoutes);
apiRouter.use('/orders', orderRoutes);

export default apiRouter;
