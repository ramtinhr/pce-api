export default async function cryptoRoutes(app) {
  app.get('/crypto/withdrawals',req => app.cryptoFunding.withdrawals(null,req.query));
  for (const action of ['approve','reject','paid']) {
    app.post(`/crypto/withdrawals/:id/${action}`,async (req,reply) => {
      if (req.headers['x-marketbot-intent'] !== 'withdrawal-review') return reply.code(403).send({error:'missing withdrawal-review intent header'});
      return app.cryptoFunding.review(req.params.id,action,req.body,`admin:${req.admin.username}`,req.headers['idempotency-key']);
    });
  }
}
