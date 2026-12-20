import { NO_CACHE } from '../../shared/utils/format.js';
import { readCookie, SESSION_COOKIE } from '../services/auth.js';
export function requireBackoffice(auth) {
  return async (req, reply) => {
    if (req.method === 'OPTIONS') return;
    const admin = await auth.authenticate(
      readCookie(req.headers.cookie, SESSION_COOKIE),
    );
    if (!admin)
      return reply
        .code(401)
        .header('cache-control', NO_CACHE)
        .send({ error: 'not signed in' });
    req.admin = admin;
    // Every authenticated mutation needs a header cross-site forms cannot send.
    // Route-specific intent values remain enforced by the money handlers.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        (typeof req.headers['x-marketbot-intent'] !== 'string' ||
         !req.headers['x-marketbot-intent'].trim()))
      return reply.code(403).send({ error: 'missing x-marketbot-intent header' });
  };
}
