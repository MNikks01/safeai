import type { RequestHandler, Response } from 'express';
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { AppError } from '../utils/errors';

export interface JwtConfig {
  issuer?: string;
  audience?: string;
  /** Production: the identity provider's JWKS endpoint (RS256 / ES256). */
  jwksUrl?: string;
  /** Local development and tests: shared HS256 secret, at least 32 bytes. */
  secret?: string;
}

/** Verifies a bearer token and returns the caller's user id (`sub`). */
export type VerifyToken = (token: string) => Promise<string>;

/** Fails closed: a missing or ambiguous configuration stops the server from starting. */
export function createVerifier(cfg: JwtConfig): VerifyToken {
  const { issuer, audience, jwksUrl, secret } = cfg;
  if (!issuer || !audience) throw new Error('JWT_ISSUER and JWT_AUDIENCE are required');
  if (Boolean(jwksUrl) === Boolean(secret)) {
    throw new Error('Set exactly one of JWT_JWKS_URL and JWT_SECRET');
  }

  // Pinning algorithms per key type rules out alg=none and HS/RS confusion.
  let key: JWTVerifyGetKey | Uint8Array;
  let algorithms: string[];
  if (jwksUrl) {
    key = createRemoteJWKSet(new URL(jwksUrl)); // cached, refetched on unknown kid
    algorithms = ['RS256', 'ES256'];
  } else {
    key = new TextEncoder().encode(secret);
    if (key.length < 32) throw new Error('JWT_SECRET must be at least 32 bytes');
    algorithms = ['HS256'];
  }

  const options = {
    issuer,
    audience,
    algorithms,
    requiredClaims: ['sub', 'exp'],
    clockTolerance: 30,
  };
  return async (token) => {
    const { payload } =
      typeof key === 'function'
        ? await jwtVerify(token, key, options)
        : await jwtVerify(token, key, options);
    return payload.sub as string; // requiredClaims guarantees it
  };
}

const unauthorized = (message: string) => new AppError(401, 'UNAUTHORIZED', message);

/** Rejects requests without a valid `Authorization: Bearer <jwt>` header with 401. */
export function requireAuth(verify: VerifyToken): RequestHandler {
  return async (req, res, next) => {
    res.set('WWW-Authenticate', 'Bearer');
    const [scheme, token] = (req.get('Authorization') ?? '').split(' ');
    if (scheme !== 'Bearer' || !token) throw unauthorized('Missing bearer token');

    let userId: string;
    try {
      userId = await verify(token);
    } catch (err) {
      // The reason is logged; the client only learns that the token was rejected.
      const reason = err instanceof errors.JOSEError ? err.code : 'ERR_UNKNOWN';
      req.log.warn({ reason }, 'token rejected');
      throw unauthorized('Invalid or expired token');
    }
    res.locals.userId = userId;
    req.log = req.log.child({ userId });
    next();
  };
}

export function userIdOf(res: Response): string {
  const id: unknown = res.locals.userId;
  if (typeof id !== 'string') throw new Error('requireAuth did not run');
  return id;
}
