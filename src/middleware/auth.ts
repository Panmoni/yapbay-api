import type { Request as ExpressRequest, NextFunction, Response } from 'express';
import jwt from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';
import { runWithAuditContext } from '../auditContext';
import type { NetworkConfig } from '../types/networks';
import { AppError } from '../utils/appError';
import { sendAppError } from '../utils/errorResponse';
import { type CustomJwtPayload, getWalletAddressFromJWT } from '../utils/jwtUtils';

// Extend Express Request interface to use existing NetworkConfig
export interface AuthenticatedRequest extends ExpressRequest {
  escrowData?: Record<string, unknown>;
  network?: NetworkConfig;
  networkId?: number;
  tradeData?: Record<string, unknown>;
  user?: CustomJwtPayload;
  validatedBuyerAccount?: Record<string, unknown>;
  validatedCreatorAccount?: Record<string, unknown>;
  validatedOffer?: Record<string, unknown>;
}

// JWT Verification Setup
const client = jwksClient({
  jwksUri:
    'https://app.dynamic.xyz/api/v0/sdk/322e23a8-06d7-445f-b525-66426d63d858/.well-known/jwks',
  rateLimit: true,
  cache: true,
  cacheMaxEntries: 5,
  cacheMaxAge: 600_000, // 10 minutes
});

function getKey(header: jwt.JwtHeader, callback: jwt.SigningKeyCallback) {
  client.getSigningKey(header.kid, (err, key) => {
    if (err) {
      callback(err);
    } else {
      const signingKey = key?.getPublicKey();
      callback(null, signingKey);
    }
  });
}

// Secure JWT Verification Middleware
export const requireJWT = (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) {
    sendAppError(req, res, new AppError(401, 'unauthorized', 'No token provided'));
    return;
  }
  const decodedHeader = jwt.decode(token, { complete: true });
  if (!decodedHeader || typeof decodedHeader === 'string') {
    sendAppError(req, res, new AppError(401, 'unauthorized', 'Invalid token format'));
    return;
  }
  const alg = decodedHeader.header.alg;
  const jwtSecret = process.env.JWT_SECRET;
  if (alg === 'HS256' && !jwtSecret) {
    sendAppError(req, res, new AppError(500, 'internal_error', 'Server configuration error'));
    return;
  }

  const jwtAudience = process.env.JWT_AUDIENCE;
  const verifyOptions: jwt.VerifyOptions = {
    algorithms: [alg === 'HS256' ? 'HS256' : 'RS256'],
    ...(jwtAudience ? { audience: jwtAudience } : {}),
  };

  // jwtSecret is guaranteed non-empty for HS256 by the check above (line 54).
  // Narrow it here for type safety without a non-null assertion.
  const hs256Secret = jwtSecret ?? '';
  const verifier =
    alg === 'HS256'
      ? (cb: jwt.VerifyCallback) => jwt.verify(token, hs256Secret, verifyOptions, cb)
      : (cb: jwt.VerifyCallback) => jwt.verify(token, getKey, verifyOptions, cb);
  verifier((err, decoded) => {
    if (err) {
      sendAppError(req, res, new AppError(401, 'unauthorized', 'Invalid token'));
      return;
    }
    req.user = decoded as CustomJwtPayload;
    // The status history actor is the wallet only: history rows can never be
    // redacted, so the identity provider's subject id stays out of them. Run
    // the rest of the chain inside the context explicitly; the JWKS callback
    // may not carry the request's async context.
    const actor = getWalletAddressFromJWT(req);
    runWithAuditContext({ source: 'api', actor }, next);
  });
};

// Admin-only guard
export const requireAdmin = (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): void => {
  if (req.user?.role !== 'admin') {
    sendAppError(req, res, new AppError(403, 'forbidden', 'Forbidden'));
    return;
  }
  next();
};
