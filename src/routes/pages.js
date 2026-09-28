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
  '/missed-opportunities': 'missed-opportunities.html',
  '/statistics': 'statistics.html',
  '/order-audit': 'order-audit.html',
  '/request-logs': 'request-logs.html',
  '/market': 'market.html',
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
    // Except the vendored font: it is 110KB, its name carries no hash, and at
    // five minutes a Persian reader re-downloads it all day. It only changes
    // when someone replaces the file, which is a deploy.
    //
    // The first argument is the Fastify reply, not a raw ServerResponse - so
    // `reply.header`, not `setHeader`. Covered by a test, because getting it
    // wrong throws inside the send pipeline on every static asset.
    setHeaders(reply, path) {
      if (path.endsWith('.woff2')) {
        reply.header('cache-control', 'public, max-age=31536000, immutable');
      }
    },
  });

  for (const [path, file] of Object.entries(PAGES)) {
    if (!existsSync(join(WEB_ROOT, file))) {
      app.log.warn({ path, file }, 'dashboard page missing, route not registered');
      continue;
    }
    app.get(path, (req, reply) => reply.sendFile(file, WEB_ROOT, { maxAge: 0 }));
  }
}
