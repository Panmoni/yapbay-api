import { z } from 'zod';

/**
 * Strict empty object: accepts `{}` and rejects any key.
 *
 * `validate()` applies it to every params/query/body target a route does not
 * declare, so a route that takes no query string rejects one instead of
 * silently ignoring it.
 */
export const emptyStrictObject = z.strictObject({});
