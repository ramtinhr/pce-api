import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import fastifyStatic from '@fastify/static';

export const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');

// URL path -> page. The web/ directory is not served wholesale: only /static
// and these explicit routes, so a stray file dropped in web/ never becomes a
// public page. A new page needs an entry here and a link from dashboard.html.
export const PAGES = {
  '/': 'dashboard.html',
  '/dashboard': 'dashboard.html',
  '/incidents': 'incidents.html',
  '/balances': 'balances.html',
  '/reconciliation': 'reconciliation.html',
  '/profit': 'profit.html',
  '/orders': 'orders.html',
  '/opportunities': 'opportunities.html',
  '/statistics': 'statistics.html',
  '/order-audit': 'order-audit.html',
  '/request-logs': 'request-logs.html',
  '/manual-trade': 'manual-trade.html',
  '/providers': 'providers.html',
  '/provider-edit': 'provider-edit.html',
};

/** @param {import('fastify').FastifyInstance} app */
export default async function pageRoutes(app) {
  await app.register(fastifyStatic, {
    root: join(WEB_ROOT, 'static'),
    prefix: '/static/',
    // Pages poll the API constantly; the assets themselves are the part worth caching briefly.
    maxAge: '5m',
  });

  for (const [path, file] of Object.entries(PAGES)) {
    if (!existsSync(join(WEB_ROOT, file))) {
      app.log.warn({ path, file }, 'dashboard page missing, route not registered');
      continue;
    }
    app.get(path, (req, reply) => reply.sendFile(file, WEB_ROOT, { maxAge: 0 }));
  }
}
