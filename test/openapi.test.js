import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { validate } from '@scalar/openapi-parser';

import { buildApp } from '../src/app.js';
import { loadOpenApiDocument, OPENAPI_PATH } from '../src/docs.js';
import { ALLOW_ALL } from './allowAll.js';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
// Served by the reference plugin itself, not part of the API.
const DOCS_ROUTE = /^\/docs(\/|$)/;

const fakePg = { async query() { return { rows: [] }; } };

/** Every METHOD /path the app serves, read back from Fastify's route tree. */
function registeredRoutes(app) {
  const routes = new Set();
  const stack = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split('\n')) {
    const m = /^((?:│ {3}| {4})*)[├└]── (\S+)(?: \(([^)]+)\))?$/.exec(line);
    if (!m) continue;
    const depth = m[1].length / 4;
    stack.length = depth;
    stack.push(m[2]);
    const path = stack.join('').replace(/:(\w+)/g, '{$1}');
    for (const method of (m[3] ?? '').split(', ')) {
      if (METHODS.includes(method.toLowerCase()) && !DOCS_ROUTE.test(path)) routes.add(`${method} ${path}`);
    }
  }
  return routes;
}

function documentedRoutes(doc) {
  const routes = new Set();
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of METHODS) if (item[method]) routes.add(`${method.toUpperCase()} ${path}`);
  }
  return routes;
}

test('the OpenAPI document is valid OpenAPI 3.1', async () => {
  const { valid, errors, version } = await validate(readFileSync(OPENAPI_PATH, 'utf8'));
  assert.deepEqual(errors, []);
  assert.equal(valid, true);
  assert.equal(version, '3.1');
});

test('every route is documented, and every documented route exists', async () => {
  const app = await buildApp({ pg: fakePg, redis: {}, logger: false, auth: ALLOW_ALL });
  await app.ready();
  const served = registeredRoutes(app);
  const documented = documentedRoutes(loadOpenApiDocument());
  await app.close();

  assert.ok(served.size > 50, `read only ${served.size} routes from Fastify - has printRoutes changed format?`);
  assert.deepEqual([...served].filter((r) => !documented.has(r)).sort(), [], 'routes missing from docs/openapi.yaml');
  assert.deepEqual([...documented].filter((r) => !served.has(r)).sort(), [], 'documented routes the app does not serve');
});

test('every operation has an id, a tag, a summary and responses', () => {
  const doc = loadOpenApiDocument();
  const tags = new Set(doc.tags.map((t) => t.name));
  const ids = new Set();
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const where = `${method.toUpperCase()} ${path}`;
      assert.ok(op.operationId, `${where} has no operationId`);
      assert.ok(!ids.has(op.operationId), `${where} reuses operationId ${op.operationId}`);
      ids.add(op.operationId);
      assert.ok(op.summary, `${where} has no summary`);
      assert.ok(op.tags?.length && op.tags.every((t) => tags.has(t)), `${where} has an undeclared tag`);
      assert.ok(Object.keys(op.responses ?? {}).length, `${where} has no responses`);
      if (path.startsWith('/backoffice/v1/') && !(op.security && op.security.length === 0)) {
        assert.ok(op.responses['401'], `${where} needs a session but documents no 401`);
      }
    }
  }
});

test('the reference and the raw document are served at /docs when enabled', async () => {
  const app = await buildApp({ pg: fakePg, redis: {}, logger: false, auth: ALLOW_ALL, docs: true });

  const page = await app.inject('/docs/');
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'], /text\/html/);

  const json = await app.inject('/docs/openapi.json');
  assert.equal(json.statusCode, 200);
  assert.equal(json.json().openapi, '3.1.0');

  const yaml = await app.inject('/docs/openapi.yaml');
  assert.equal(yaml.statusCode, 200);
  await app.close();

  const off = await buildApp({ pg: fakePg, redis: {}, logger: false, auth: ALLOW_ALL });
  assert.equal((await off.inject('/docs/')).statusCode, 404);
  await off.close();
});
