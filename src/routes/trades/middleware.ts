import type { NextFunction, Response } from 'express';
import { query } from '../../db';
import { logError } from '../../logger';
import type { AuthenticatedRequest } from '../../middleware/auth';
import { AppError } from '../../utils/appError';
import { sendAppError } from '../../utils/errorResponse';
import { getWalletAddressFromJWT } from '../../utils/jwtUtils';

export const requireTradeParticipant = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const { id } = req.params;
  const networkId = req.networkId!;
  const requesterWalletAddress = getWalletAddressFromJWT(req);

  if (!requesterWalletAddress) {
    sendAppError(
      req,
      res,
      new AppError(401, 'unauthorized', 'Authentication required to access trade'),
    );
    return;
  }

  try {
    // Fetch trade data including all potential participant account IDs
    const tradeResult = await query(
      'SELECT *, leg1_seller_account_id, leg1_buyer_account_id, leg2_seller_account_id, leg2_buyer_account_id FROM trades WHERE id = $1 AND network_id = $2',
      [id, networkId],
    );

    if (tradeResult.length === 0) {
      sendAppError(req, res, new AppError(404, 'not_found', 'Trade not found'));
      return;
    }

    const tradeData = tradeResult[0];

    // Collect unique, non-null participant account IDs
    const participantAccountIds = [
      tradeData.leg1_seller_account_id,
      tradeData.leg1_buyer_account_id,
      tradeData.leg2_seller_account_id,
      tradeData.leg2_buyer_account_id,
    ].filter((accountId): accountId is number => accountId !== null && accountId !== undefined);

    const uniqueParticipantAccountIds = [...new Set(participantAccountIds)];

    if (uniqueParticipantAccountIds.length === 0) {
      logError(
        `Trade ${id} has no valid participant account IDs.`,
        new Error('Missing participant account IDs in trade data'),
      );
      sendAppError(
        req,
        res,
        new AppError(500, 'internal_error', 'Internal server error processing trade participants'),
      );
      return;
    }

    // Fetch wallet addresses for all participants in one query
    const accountsResult = await query(
      'SELECT id, wallet_address FROM accounts WHERE id = ANY($1::int[])',
      [uniqueParticipantAccountIds],
    );

    // Create a set of participant wallet addresses (lowercase)
    const participantWallets = new Set(
      accountsResult.map((acc) => acc.wallet_address.toLowerCase()),
    );

    // Check if the requester is a participant
    if (!participantWallets.has(requesterWalletAddress.toLowerCase())) {
      sendAppError(
        req,
        res,
        new AppError(403, 'forbidden', 'Forbidden: You are not authorized to access this trade'),
      );
      return;
    }

    // Store trade data for use in route handlers
    req.tradeData = tradeData;
    next();
  } catch (err) {
    logError(`Error checking trade participation for trade ${id}`, err as Error);
    sendAppError(req, res, new AppError(500, 'internal_error', 'Internal server error'));
  }
};

export const requireTradeParticipantForUpdate = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const { id } = req.params;
  const networkId = req.networkId!;
  const jwtWalletAddress = getWalletAddressFromJWT(req);

  if (!jwtWalletAddress) {
    sendAppError(req, res, new AppError(403, 'wallet_claim_missing', 'No wallet address in token'));
    return;
  }

  try {
    const trade = await query('SELECT * FROM trades WHERE id = $1 AND network_id = $2', [
      id,
      networkId,
    ]);
    if (trade.length === 0) {
      sendAppError(req, res, new AppError(404, 'not_found', 'Trade not found'));
      return;
    }

    const sellerWallet = await query('SELECT wallet_address FROM accounts WHERE id = $1', [
      trade[0].leg1_seller_account_id,
    ]);
    const buyerWallet = await query('SELECT wallet_address FROM accounts WHERE id = $1', [
      trade[0].leg1_buyer_account_id,
    ]);

    const isParticipant =
      (sellerWallet.length > 0 &&
        sellerWallet[0].wallet_address.toLowerCase() === jwtWalletAddress.toLowerCase()) ||
      (buyerWallet.length > 0 &&
        buyerWallet[0].wallet_address.toLowerCase() === jwtWalletAddress.toLowerCase());

    if (!isParticipant) {
      sendAppError(
        req,
        res,
        new AppError(403, 'forbidden', 'Unauthorized: Only trade participants can update'),
      );
      return;
    }

    req.tradeData = trade[0];
    next();
  } catch (err) {
    logError(`Error checking trade update permissions for trade ${id}`, err as Error);
    sendAppError(req, res, new AppError(500, 'internal_error', 'Internal server error'));
  }
};
