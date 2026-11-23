import type { NextFunction, Response } from 'express';
import { query } from '../db';
import { logError } from '../logger';
import { AppError } from '../utils/appError';
import { sendAppError } from '../utils/errorResponse';
import { getWalletAddressFromJWT } from '../utils/jwtUtils';
import type { AuthenticatedRequest } from './auth';

// Middleware to check ownership
export const restrictToOwner = (resourceType: 'account' | 'offer', resourceKey: string) => {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    const walletAddress = getWalletAddressFromJWT(req);
    if (!walletAddress) {
      console.error('[restrictToOwner] Failed to get wallet address from JWT for ownership check.');
      sendAppError(
        req,
        res,
        new AppError(
          403,
          'wallet_claim_missing',
          'No wallet address could be extracted from token',
        ),
      );
      return;
    }
    const resourceId = req.params.id || req.body[resourceKey];
    try {
      const table = resourceType === 'account' ? 'accounts' : 'offers';
      const column = resourceType === 'account' ? 'wallet_address' : 'creator_account_id';

      let result: Record<string, unknown>[];
      if (resourceType === 'offer' && req.networkId) {
        // For offers, include network filtering
        result = await query(`SELECT ${column} FROM ${table} WHERE id = $1 AND network_id = $2`, [
          resourceId,
          req.networkId,
        ]);
      } else {
        // For accounts (cross-network) or when network not available
        result = await query(`SELECT ${column} FROM ${table} WHERE id = $1`, [resourceId]);
      }

      const row = result[0];
      if (!row) {
        sendAppError(req, res, new AppError(404, 'not_found', `${resourceType} not found`));
        return;
      }
      const ownerField = resourceType === 'offer' ? row.creator_account_id : row.wallet_address;

      let ownerWalletAddress: string;
      if (resourceType === 'offer') {
        const accountCheck = await query('SELECT wallet_address FROM accounts WHERE id = $1', [
          ownerField,
        ]);
        const account = accountCheck[0];
        if (!account) {
          sendAppError(
            req,
            res,
            new AppError(404, 'not_found', `Creator account for ${resourceType} not found`),
          );
          return;
        }
        const raw = account.wallet_address;
        if (typeof raw !== 'string' || raw === '') {
          // Schema drift or soft-deleted account — fail loudly rather than
          // crashing on .toLowerCase(). 404 is the closest HTTP contract.
          sendAppError(
            req,
            res,
            new AppError(404, 'not_found', 'Creator account wallet_address missing'),
          );
          return;
        }
        ownerWalletAddress = raw;
      } else {
        if (typeof ownerField !== 'string' || ownerField === '') {
          sendAppError(
            req,
            res,
            new AppError(404, 'not_found', `${resourceType} has no wallet_address`),
          );
          return;
        }
        ownerWalletAddress = ownerField;
      }

      if (ownerWalletAddress.toLowerCase() !== walletAddress.toLowerCase()) {
        sendAppError(
          req,
          res,
          new AppError(
            403,
            'forbidden',
            `Unauthorized: You can only manage your own ${resourceType}s`,
          ),
        );
        return;
      }
      next();
    } catch (err) {
      logError(
        `[restrictToOwner] Error checking ownership for ${resourceType} ${resourceId}`,
        err as Error,
      );
      sendAppError(req, res, new AppError(500, 'internal_error', 'Internal server error'));
    }
  };
};
