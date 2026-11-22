import type { NextFunction, Request, Response } from 'express';
import { NetworkService } from '../services/networkService';
import {
  InvalidNetworkError,
  type NetworkConfig,
  NetworkInactiveError,
  NetworkNotFoundError,
  type NetworkRequest,
  NetworkType,
} from '../types/networks';
import { AppError } from '../utils/appError';
import { sendAppError } from '../utils/errorResponse';

// Extend Request interface to include network context and request ID
declare global {
  namespace Express {
    interface Request extends NetworkRequest {
      network?: NetworkConfig;
      networkId?: number;
      requestId?: string;
    }
  }
}

/**
 * Get all valid network names from the NetworkType enum
 */
function getValidNetworks(): string[] {
  return Object.values(NetworkType);
}

/**
 * Middleware that requires a network to be specified and validates it
 * Throws error if network is missing, invalid, or inactive
 */
export async function requireNetwork(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const network = await NetworkService.getNetworkFromRequest(req);
    req.network = network;
    req.networkId = network.id;
    next();
  } catch (error) {
    if (error instanceof InvalidNetworkError) {
      sendAppError(
        req,
        res,
        new AppError(400, 'invalid_network', 'Invalid network specified', {
          reason: error.message,
          validNetworks: getValidNetworks(),
        }),
      );
      return;
    }

    if (error instanceof NetworkInactiveError) {
      sendAppError(
        req,
        res,
        new AppError(503, 'network_unavailable', 'Network unavailable', { reason: error.message }),
      );
      return;
    }

    if (error instanceof NetworkNotFoundError) {
      sendAppError(
        req,
        res,
        new AppError(404, 'not_found', 'Network not found', { reason: error.message }),
      );
      return;
    }

    // Unexpected error
    console.error('Network middleware error:', error);
    sendAppError(req, res, new AppError(500, 'internal_error', 'Internal server error'));
  }
}

/**
 * Middleware that optionally adds network context
 * Uses default network if none specified
 * Does not throw errors for missing network header
 */
export async function optionalNetwork(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const network = await NetworkService.getNetworkFromRequest(req);
    req.network = network;
    req.networkId = network.id;
    next();
  } catch (error) {
    if (error instanceof InvalidNetworkError || error instanceof NetworkInactiveError) {
      // For optional network, fall back to default instead of erroring
      try {
        const defaultNetwork = await NetworkService.getDefaultNetwork();
        req.network = defaultNetwork;
        req.networkId = defaultNetwork.id;
        next();
      } catch (defaultError) {
        console.error('Failed to get default network:', defaultError);
        sendAppError(req, res, new AppError(500, 'internal_error', 'Network configuration error'));
      }
    } else {
      console.error('Network middleware error:', error);
      sendAppError(req, res, new AppError(500, 'internal_error', 'Internal server error'));
    }
  }
}

/**
 * Middleware specifically for admin routes that need network context
 * Similar to requireNetwork but with admin-specific error messages
 */
export async function requireNetworkAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const networkName = req.headers['x-network-name'] as string;

    if (!networkName) {
      sendAppError(
        req,
        res,
        new AppError(
          400,
          'invalid_network',
          'X-Network-Name header is required for admin operations',
          { validNetworks: getValidNetworks() },
        ),
      );
      return;
    }

    const network = await NetworkService.getNetworkByName(networkName);
    if (!network) {
      sendAppError(
        req,
        res,
        new AppError(400, 'invalid_network', `Network '${networkName}' not found`, {
          validNetworks: getValidNetworks(),
        }),
      );
      return;
    }

    // For admin operations, allow inactive networks (they might need to manage them)
    req.network = network;
    req.networkId = network.id;
    next();
  } catch (error) {
    console.error('Admin network middleware error:', error);
    sendAppError(req, res, new AppError(500, 'internal_error', 'Internal server error'));
  }
}

/**
 * Middleware that validates network ID from request parameters
 * Used for routes like /admin/networks/:networkId
 */
export async function validateNetworkParam(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const networkId = Number.parseInt(String(req.params.networkId), 10);

    if (Number.isNaN(networkId)) {
      sendAppError(
        req,
        res,
        new AppError(400, 'invalid_network', 'Network ID must be a valid number'),
      );
      return;
    }

    const network = await NetworkService.getNetworkById(networkId);
    if (!network) {
      sendAppError(
        req,
        res,
        new AppError(404, 'not_found', `Network with ID ${networkId} not found`),
      );
      return;
    }

    req.network = network;
    req.networkId = network.id;
    next();
  } catch (error) {
    console.error('Network param validation error:', error);
    sendAppError(req, res, new AppError(500, 'internal_error', 'Internal server error'));
  }
}

/**
 * Middleware that adds network information to response headers
 * Useful for debugging and client-side network awareness
 */
export function addNetworkHeaders(req: Request, res: Response, next: NextFunction): void {
  if (req.network) {
    res.setHeader('X-Network-Name', req.network.name);
    res.setHeader('X-Network-Chain-Id', req.network.chainId.toString());
    res.setHeader('X-Network-Is-Testnet', req.network.isTestnet.toString());
  }
  next();
}
