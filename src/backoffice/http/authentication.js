import { rolesOf } from '../services/access.js';
import { NO_CACHE } from '../../shared/utils/format.js';
import { readCookie, SESSION_COOKIE } from '../services/auth.js';
export function requireBackoffice(auth) {
  return async (req, reply) => {
    if (req.method === 'OPTIONS') return;
    const admin = await auth.authenticate(readCookie(req.headers.cookie, SESSION_COOKIE));
    if (!admin) return reply.code(401).header('cache-control', NO_CACHE).send({ error: 'not signed in' });
    // Match the registered route, never an untrusted URL prefix.
    const path = req.routeOptions.url;
    const personal = [
      '/backoffice/v1/auth/me',
      '/backoffice/v1/auth/password',
      '/backoffice/v1/settings/security',
      '/backoffice/v1/settings/security/setup',
      '/backoffice/v1/settings/security/enable',
      '/backoffice/v1/settings/security/disable',
    ];
    const roles = rolesOf(admin);
    if (!roles.length) return reply.code(403).send({ error: 'admin role required' });
    if (
      !roles.includes('admin') &&
      !personal.includes(path) &&
      !roles.some((role) => req.routeOptions.config.roles?.includes(role))
    )
      return reply.code(403).send({ error: 'insufficient permissions' });
    req.admin = admin;
    // Every authenticated mutation needs a header cross-site forms cannot send.
    // Route-specific intent values remain enforced by the money handlers.
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      (typeof req.headers['x-marketbot-intent'] !== 'string' || !req.headers['x-marketbot-intent'].trim())
    )
      return reply.code(403).send({ error: 'missing x-marketbot-intent header' });
  };
}
