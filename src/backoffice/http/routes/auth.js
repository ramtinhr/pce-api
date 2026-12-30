import { accountAccess } from '../../services/access.js';
// Sign-in, sign-out and admin accounts for the dashboard. The session check
// every other route sits behind is `requireAdmin`, installed in app.js.

import { NO_CACHE } from '../../../shared/utils/format.js';
import { LoginThrottle, readCookie, SESSION_COOKIE, sessionCookie } from '../../services/auth.js';

const INVALID = 'invalid username or password';

function parseId(raw) {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    const err = new Error('invalid admin id');
    err.statusCode = 400;
    throw err;
  }
  return id;
}

/** onRequest hook: 401 unless the request carries a live session. */
/** Routes reachable without a session. */
export function publicAuthRoutes({ auth, throttle = new LoginThrottle() }) {
  return async (app) => {
    app.post('/auth/login', async (req, reply) => {
      reply.header('cache-control', NO_CACHE);
      const { username, password, authenticator_code } = req.body || {};
      if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
        return reply.code(400).send({ error: 'username and password are required' });
      }
      const wait = throttle.retryAfter(req.ip, username);
      if (wait > 0) {
        return reply.code(429).header('retry-after', String(wait))
          .send({ error: 'too many failed attempts - try again later', retry_after: wait });
      }
      const session = await auth.login(username, password, { ip: req.ip, userAgent: req.headers['user-agent'], authenticatorCode: authenticator_code });
      if (!session) {
        throttle.fail(req.ip, username);
        req.log.warn({ username: String(username).slice(0, 64), ip: req.ip }, 'dashboard login failed');
        return reply.code(401).send({ error: INVALID });
      }
      if (session.factor) {
        if (authenticator_code) throttle.fail(req.ip, username);
        return reply.code(400).send({ error: session.factor, code: session.factor });
      }
      throttle.succeed(req.ip, username);
      req.log.info({ username: session.admin.username, ip: req.ip }, 'dashboard login');
      reply.header('set-cookie', sessionCookie(req, session.token, auth.ttlSeconds));
      return { admin: session.admin };
    });

    // Public so that a browser holding a dead cookie can still clear it.
    app.post('/auth/logout', async (req, reply) => {
      await auth.logout(readCookie(req.headers.cookie, SESSION_COOKIE));
      reply.header('set-cookie', sessionCookie(req, '', 0)).header('cache-control', NO_CACHE);
      return reply.code(204).send();
    });
  };
}

/** Routes behind the session check. */
export function authRoutes({ auth }) {
  return async (app) => {
    app.addHook('onSend', async (req, reply) => {
      reply.header('cache-control', NO_CACHE);
    });

    app.get('/auth/me', async (req) => ({ admin: { id: req.admin.id, username: req.admin.username, ...accountAccess(req.admin) } }));

    app.get('/settings/security', (req) => auth.settings(req.admin));
    for (const action of ['setup', 'enable', 'disable']) {
      app.post('/settings/security/' + action, { bodyLimit: 4096 }, (req) =>
        auth.settings(req.admin, action, req.body?.code, req.body?.password));
    }

    app.post('/auth/password', async (req) => {
      const { current_password: current, new_password: next } = req.body || {};
      await auth.changeOwnPassword(req.admin, current, next);
      req.log.info({ username: req.admin.username }, 'dashboard admin changed their password');
      return { ok: true };
    });

    app.get('/admins', async () => ({ admins: await auth.listAdmins() }));

    app.post('/admins', async (req, reply) => {
      const { username, password } = req.body || {};
      if (!req.body?.role && !req.body?.roles) return reply.code(400).send({error:'choose an account role'});
      const admin = await auth.createAdmin(username, password, req.admin.id, req.body);
      req.log.info({ by: req.admin.username, username: admin.username }, 'dashboard admin created');
      return reply.code(201).send({ admin });
    });

    app.post('/admins/:id/access', async req => {
      const admin=await auth.changeAccess(parseId(req.params.id),req.admin,req.body ?? {});
      req.log.info({by:req.admin.username,admin},'dashboard permissions changed');
      return {admin};
    });

    app.post('/admins/:id/password', async (req) => {
      const id = parseId(req.params.id);
      if (id === req.admin.id) {
        const err = new Error('change your own password with your current one');
        err.statusCode = 400;
        throw err;
      }
      await auth.setPassword(id, (req.body || {}).password);
      req.log.info({ by: req.admin.username, id }, 'dashboard admin password reset');
      return { ok: true };
    });

    app.delete('/admins/:id', async (req, reply) => {
      const id = parseId(req.params.id);
      await auth.deleteAdmin(id, req.admin);
      req.log.info({ by: req.admin.username, id }, 'dashboard admin removed');
      return reply.code(204).send();
    });
  };
}
