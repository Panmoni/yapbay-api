import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { query } from '../../db';
import { logError } from '../../logger';
import { withErrorHandling } from '../../middleware/errorHandler';
import { requireNetwork } from '../../middleware/networkMiddleware';
import { validate } from '../../middleware/validate';
import { validateResponse } from '../../middleware/validateResponse';
import {
  getOfferResponseSchema,
  listOffersQuerySchema,
  listOffersResponseSchema,
  offerIdParamsSchema,
} from '../../schemas/offers';
import { AppError } from '../../utils/appError';
import { sendAppError } from '../../utils/errorResponse';
import { getWalletAddressFromJWT } from '../../utils/jwtUtils';
import { sendNetworkResponse } from '../../utils/routeHelpers';

// Extended request type that includes user property from JWT middleware
interface AuthenticatedRequest extends Request {
  user?: {
    walletAddress?: string;
    [key: string]: unknown;
  };
}

const router = express.Router();

// Get offer details (publicly accessible)
router.get(
  '/:id',
  requireNetwork,
  validate({ params: offerIdParamsSchema, query: z.strictObject({}) }),
  validateResponse(getOfferResponseSchema),
  withErrorHandling(async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const networkId = req.networkId!;
    try {
      const result = await query('SELECT * FROM offers WHERE id = $1 AND network_id = $2', [
        id,
        networkId,
      ]);
      if (result.length === 0) {
        sendAppError(req, res, new AppError(404, 'not_found', 'Offer not found'));
        return;
      }
      sendNetworkResponse(res, result[0], req.network!.name, 'offer');
    } catch (err) {
      logError('[GET /offers/:id] Error fetching offer', err as Error);
      sendAppError(req, res, new AppError(500, 'internal_error', 'Internal server error'));
    }
  }),
);

// List offers (publicly accessible but can filter by owner if authenticated)
router.get(
  '/',
  requireNetwork,
  validate({ query: listOffersQuerySchema }),
  validateResponse(listOffersResponseSchema),
  withErrorHandling(async (req: Request, res: Response): Promise<void> => {
    const { type, token, owner } = req.query;
    const networkId = req.networkId!;
    try {
      let sql = 'SELECT * FROM offers WHERE network_id = $1';
      const params: (string | number)[] = [networkId];

      if (type) {
        sql += ` AND offer_type = $${params.length + 1}`;
        params.push(type as string);
      }
      if (token) {
        sql += ` AND token = $${params.length + 1}`;
        params.push(token as string);
      }

      // If authenticated and requesting own offers
      const walletAddress = (req as AuthenticatedRequest).user
        ? getWalletAddressFromJWT(req as AuthenticatedRequest)
        : undefined;
      if (owner === 'me' && walletAddress) {
        sql += ` AND creator_account_id IN (SELECT id FROM accounts WHERE LOWER(wallet_address) = LOWER($${params.length + 1}))`;
        params.push(walletAddress);
      } else if (owner === 'me' && !walletAddress) {
        console.warn(
          '[GET /offers] owner=me filter requested but no wallet address found in token.',
        );
      }

      const result = await query(sql, params);
      sendNetworkResponse(res, result, req.network!.name, 'offers');
    } catch (err) {
      logError('[GET /offers] Error fetching offers', err as Error);
      sendAppError(req, res, new AppError(500, 'internal_error', 'Internal server error'));
    }
  }),
);

export default router;
