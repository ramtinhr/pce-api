import { bearerToken } from '../authentication.js';
export default async function authRoutes(app, { auth, requireCustomer }) {
  app.post('/auth/web/send', (req) => auth.send(req.body?.phone, req.ip));
  app.post('/auth/web/verify', (req) =>
    auth.verify(req.body?.challenge_id, req.body?.code),
  );
  app.post('/auth/logout', async (req, reply) => {
    await auth.logout(bearerToken(req));
    return reply.code(204).send();
  });
  app.get('/me', { preHandler: requireCustomer }, (req) => ({
    user: req.customer,
    verified: true,
  }));
}
