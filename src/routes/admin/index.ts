import express from 'express';
import { idempotency } from '../../middleware/idempotency';
import deadlinesRouter from './deadlines';
import escrowsRouter from './escrows';
import tradesRouter from './trades';

const router = express.Router();

// Admin writes require an Idempotency-Key, so a retried request cannot apply
// a write (and its audit entry) twice. GET requests skip the middleware.
router.use(idempotency({ required: true }));

// Mount admin routes
router.use('/trades', tradesRouter);
router.use('/deadline-stats', deadlinesRouter);
router.use('/escrows', escrowsRouter);

export default router;
