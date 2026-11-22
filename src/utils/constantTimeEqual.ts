import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Compare two secret strings in constant time.
 *
 * Both sides are hashed with SHA-256 first, so `timingSafeEqual` always sees
 * two 32-byte buffers: it never throws on a length mismatch, and the time taken
 * reveals neither the match position nor the secret's length.
 *
 * Use this for every direct comparison of an API key, bearer token, shared
 * secret, webhook signature or credential. Never compare those with `===`.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}
