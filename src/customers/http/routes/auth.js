import { bearerToken } from '../authentication.js';
export default async function authRoutes(app, { auth, requireCustomer }) {
  app.post('/auth/web/send', (req) => auth.send(req.body?.phone, req.ip));
  app.post('/auth/web/verify', (req) =>
    auth.verify(req.body?.challenge_id, req.body?.code, req.body?.authenticator_code),
  );
  app.post('/auth/signup/phone/send', { bodyLimit: 4096 }, (req) =>
    auth.sendSignupPhone(req.body?.phone, req.ip),
  );
  app.post('/auth/signup/phone/verify', { bodyLimit: 4096 }, (req) =>
    auth.verifySignupPhone(req.body?.challenge_id, req.body?.code),
  );
  app.post('/auth/signup/complete', { bodyLimit: 4096 }, async (req, reply) =>
    reply.code(201).send(await auth.completeSignup(req.body)),
  );
  app.post('/auth/logout', async (req, reply) => {
    await auth.logout(bearerToken(req));
    return reply.code(204).send();
  });
  app.get('/settings/security', { preHandler: requireCustomer }, (req, reply) => {
    reply.header('cache-control', 'no-store');
    return auth.settings(req.customer);
  });
  for (const action of ['setup', 'enable', 'disable']) {
    app.post('/settings/security/' + action, { preHandler: requireCustomer, bodyLimit: 4096 }, (req, reply) => {
      reply.header('cache-control', 'no-store');
      return auth.settings(req.customer, action, req.body?.code);
    });
  }
  app.get('/me', { preHandler: requireCustomer }, (req) => ({
    user: req.customer,
    verified: true,
  }));
}
