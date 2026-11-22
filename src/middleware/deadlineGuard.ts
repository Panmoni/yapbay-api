import type { NextFunction, Request, Response } from 'express';
import { query } from '../db';
import { AppError } from '../utils/appError';
import { sendAppError } from '../utils/errorResponse';

// States where a trade should not be cancelled, regardless of deadline
const UNCANCELABLE_STATES = ['FIAT_PAID', 'RELEASED', 'DISPUTED', 'RESOLVED'];

/**
 * Middleware to enforce a timestamp deadline on trades.
 * @param deadlineField Column name for deadline in trades table
 * @param errorMsg Error message returned when deadline has passed
 */
export function deadlineGuard(deadlineField: string, errorMsg: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const { id } = req.params;
    const result = await query(
      `SELECT ${deadlineField}, leg1_state, leg2_state FROM trades WHERE id = $1`,
      [id],
    );
    if (result.length === 0) {
      sendAppError(req, res, new AppError(404, 'not_found', 'Trade not found'));
      return;
    }

    // Check if trade is in an uncancelable state
    const trade = result[0];
    if (
      UNCANCELABLE_STATES.includes(trade.leg1_state) ||
      UNCANCELABLE_STATES.includes(trade.leg2_state)
    ) {
      sendAppError(
        req,
        res,
        new AppError(400, 'trade_not_cancellable', 'Trade cannot be cancelled', {
          reason: `Trade is in state leg1=${trade.leg1_state}, leg2=${trade.leg2_state} which prevents cancellation`,
        }),
      );
      return;
    }

    const dl = trade[deadlineField] as Date | string;
    if (dl && new Date() > new Date(dl)) {
      sendAppError(req, res, new AppError(400, 'trade_not_cancellable', errorMsg));
      return;
    }
    next();
  };
}
