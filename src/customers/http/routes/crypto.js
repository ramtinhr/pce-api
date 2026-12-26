import { accountPolicy, requireAccess } from '../../../shared/services/accountPolicy.js';

export default async function cryptoRoutes(app, { requireCustomer }) {
  const guard = { preHandler: requireCustomer };
  app.get('/crypto/assets', guard, async req => {
    const [catalog, policy] = await Promise.all([
      app.cryptoFunding.assets(), accountPolicy(app.pg, req.customer.id),
    ]);
    const rules = new Map(policy.rules.map(rule => [rule.operation + ':' + rule.asset, rule]));
    const assets = catalog.assets.map(asset => {
      const deposit = rules.get('deposit:' + asset.asset);
      const withdrawal = rules.get('withdrawal:' + asset.asset);
      const canDeposit = deposit.enabled && deposit.daily_remaining !== '0' && deposit.monthly_remaining !== '0';
      return {
        ...asset,
        deposit_enabled: asset.deposit_enabled && canDeposit,
        deposit_disabled_reason: canDeposit ? asset.deposit_disabled_reason : 'account_limit',
        withdrawal_enabled: asset.withdrawal_enabled && withdrawal.enabled,
        deposit_fee_bps: deposit.fee_bps,
        withdrawal_fee_bps: withdrawal.fee_bps,
      };
    });
    return { assets };
  });
  app.post('/crypto/deposit-address',guard,async req => {
    await requireAccess(app.pg, req.customer.id, 'deposit', req.body?.asset);
    return app.cryptoFunding.address(req.customer.id,req.body);
  });
  app.get('/crypto/deposits',guard,req => app.cryptoFunding.deposits(req.customer.id));
  app.post('/crypto/deposits',guard,req => app.cryptoFunding.deposit(req.customer.id,req.body,req.headers['idempotency-key']));
  app.get('/crypto/withdrawals',guard,req => app.cryptoFunding.withdrawals(req.customer.id,req.query));
  app.post('/crypto/withdrawals',guard,req => app.cryptoFunding.withdraw(req.customer.id,req.body,req.headers['idempotency-key']));
  app.post('/crypto/withdrawals/:id/cancel',guard,req => app.cryptoFunding.cancel(req.customer.id,req.params.id,req.headers['idempotency-key']));
}
