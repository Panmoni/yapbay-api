import type { NextFunction, Response } from 'express';
import { query } from '../../db';
import type { AuthenticatedRequest } from '../../middleware/auth';
import { AppError } from '../../utils/appError';
import { sendAppError } from '../../utils/errorResponse';
import { getWalletAddressFromJWT } from '../../utils/jwtUtils';

export const requireEscrowParticipant = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const { onchainEscrowId } = req.params;
  const networkId = req.networkId!;
  const jwtWalletAddress = getWalletAddressFromJWT(req);

  if (!jwtWalletAddress) {
    sendAppError(req, res, new AppError(401, 'unauthorized', 'Authentication required'));
    return;
  }

  try {
    // Verify the user is involved in this escrow on this network
    const escrowCheck = await query(
      `SELECT e.* FROM escrows e
       WHERE e.onchain_escrow_id = $1 AND e.network_id = $2
       AND (LOWER(e.seller_address) = LOWER($3) OR LOWER(e.buyer_address) = LOWER($3))`,
      [onchainEscrowId, networkId, jwtWalletAddress],
    );

    if (escrowCheck.length === 0) {
      sendAppError(req, res, new AppError(404, 'not_found', 'Escrow not found or access denied'));
      return;
    }

    req.escrowData = escrowCheck[0];
    next();
  } catch (error) {
    console.error('Error checking escrow access:', error);
    sendAppError(req, res, new AppError(500, 'internal_error', 'Failed to verify escrow access'));
  }
};

export const requireEscrowList = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const jwtWalletAddress = getWalletAddressFromJWT(req);

  if (!jwtWalletAddress) {
    sendAppError(
      req,
      res,
      new AppError(404, 'wallet_claim_missing', 'Wallet address not found in token'),
    );
    return;
  }

  next();
};
