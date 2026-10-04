// The API reference: docs/openapi.yaml rendered by Scalar at /docs, with the raw
// document at /docs/openapi.json and /docs/openapi.yaml. Served by the API itself
// so the reference's "Test Request" runs on the same origin, with the session
// cookie the login endpoint sets.
//
// The document is written by hand rather than generated from route schemas:
// adding schemas to the routes would make Fastify start validating and
// stripping bodies the handlers already check themselves. test/openapi.test.js
// fails when a route and the document disagree.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import apiReference from '@scalar/fastify-api-reference';
import YAML from 'yaml';

export const OPENAPI_PATH = fileURLToPath(new URL('../docs/openapi.yaml', import.meta.url));

export function loadOpenApiDocument() {
  return YAML.parse(readFileSync(OPENAPI_PATH, 'utf8'));
}

/** @param {import('fastify').FastifyInstance} app */
export async function docsRoutes(app) {
  await app.register(apiReference, {
    routePrefix: '/docs',
    logLevel: 'warn',
    configuration: {
      content: loadOpenApiDocument(),
      pageTitle: 'MarketBot API Reference',
      theme: 'purple',
      layout: 'modern',
      defaultHttpClient: { targetKey: 'shell', clientKey: 'curl' },
      documentDownloadType: 'both',
      orderRequiredPropertiesFirst: true,
      showOperationId: false,
      // Nothing leaves the page: no font CDN, no usage pings, no hosted proxy.
      withDefaultFonts: false,
      telemetry: false,
      mcp: { disabled: true },
    },
  });
}
