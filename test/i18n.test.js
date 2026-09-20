import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../src/app.js';

// The dashboard is translated at run time from web/static/locales/*.js. Nothing
// type-checks a key, so a rename or a new string reaches the browser as the
// literal key on screen - in the language the person cannot read, which is
// exactly where nobody is looking. These tests are that check.

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const LOCALES = join(WEB, 'static', 'locales');

/** Runs the catalogue files the way a browser does and collects what they register. */
function loadCatalogues() {
  const registered = {};
  const sandbox = { register: (code, def) => { registered[code] = def; } };
  for (const file of readdirSync(LOCALES).filter((f) => f.endsWith('.js'))) {
    // eslint-disable-next-line no-new-func
    new Function('MarketBotI18n', readFileSync(join(LOCALES, file), 'utf8'))(sandbox);
  }
  return registered;
}

const catalogues = loadCatalogues();
const FALLBACK = 'en';

const placeholders = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');

test('every locale registers the metadata the runtime reads', () => {
  assert.ok(catalogues[FALLBACK], 'the fallback catalogue must exist');
  for (const [code, def] of Object.entries(catalogues)) {
    assert.ok(def.name, `${code}: needs an endonym for the switcher`);
    assert.ok(['ltr', 'rtl'].includes(def.dir), `${code}: dir must be ltr or rtl`);
    assert.ok(Object.keys(def.strings || {}).length > 0, `${code}: has no strings`);
  }
});

test('every locale covers the English catalogue exactly', () => {
  const base = Object.keys(catalogues[FALLBACK].strings);
  for (const [code, def] of Object.entries(catalogues)) {
    if (code === FALLBACK) continue;
    const keys = Object.keys(def.strings);
    const missing = base.filter((k) => !(k in def.strings));
    const extra = keys.filter((k) => !(k in catalogues[FALLBACK].strings));
    assert.deepEqual(missing, [], `${code}: missing keys`);
    // An extra key is a key nothing reads - usually a typo in this file, or a
    // string the English catalogue dropped and this one kept.
    assert.deepEqual(extra, [], `${code}: keys no other locale has`);
  }
});

test('translations keep the placeholders their English original has', () => {
  for (const [code, def] of Object.entries(catalogues)) {
    if (code === FALLBACK) continue;
    for (const [key, value] of Object.entries(def.strings)) {
      const expected = placeholders(catalogues[FALLBACK].strings[key]);
      assert.equal(placeholders(value), expected,
        `${code}: ${key} has placeholders (${placeholders(value)}), English has (${expected})`);
    }
  }
});

// ---- Key usage ------------------------------------------------------------

// Every namespace the catalogue defines. A *whole* quoted literal shaped like
// one of these is a translation key; matching the whole literal is what keeps
// `providers.length` and `/static/shell.js` out of the results.
const NAMESPACES = [...new Set(Object.keys(catalogues[FALLBACK].strings).map((k) => k.split('.')[0]))];
const LITERAL_RE = /'([^'\n]+)'|"([^"\n]+)"/g;
const KEY_RE = new RegExp(`^(?:${NAMESPACES.join('|')})(?:\\.[A-Za-z0-9]+)+$`);

function sourceFiles() {
  const html = readdirSync(WEB).filter((f) => f.endsWith('.html')).map((f) => join(WEB, f));
  const js = readdirSync(join(WEB, 'static'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => join(WEB, 'static', f));
  return [...html, ...js];
}

/**
 * A key resolves if the catalogue has it outright, has its `.other` plural
 * form, or has anything beneath it - the last case being a prefix a caller
 * completes at run time (`manual.mode.volumeOnly` + `.buy`).
 */
function resolves(key) {
  const strings = catalogues[FALLBACK].strings;
  if (key in strings || `${key}.other` in strings) return true;
  return Object.keys(strings).some((k) => k.startsWith(`${key}.`));
}

test('every key the pages and scripts use exists in the catalogue', () => {
  const unknown = new Set();
  for (const file of sourceFiles()) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(LITERAL_RE)) {
      const literal = match[1] ?? match[2];
      if (!KEY_RE.test(literal) || resolves(literal)) continue;
      unknown.add(`${file.slice(WEB.length + 1)}: ${literal}`);
    }
    // HTML attributes are matched by the literal sweep above; this catches the
    // shape being wrong rather than the key being unknown.
    for (const attr of text.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]*)"/g)) {
      const key = attr[1];
      if (!key || key.includes('${') || key.startsWith('{')) continue; // rendered at run time
      assert.ok(resolves(key), `${file.slice(WEB.length + 1)}: data-i18n key "${key}" is not in the catalogue`);
    }
  }
  assert.deepEqual([...unknown], [], 'keys used in source but missing from the catalogue');
});

test('every page loads the i18n runtime before anything it translates', () => {
  for (const file of readdirSync(WEB).filter((f) => f.endsWith('.html'))) {
    const text = readFileSync(join(WEB, file), 'utf8');
    const head = text.slice(0, text.indexOf('</head>'));
    assert.ok(head.includes('/static/i18n.js'), `${file}: i18n.js must load in <head>`);
    for (const code of Object.keys(catalogues)) {
      assert.ok(head.includes(`/static/locales/${code}.js`), `${file}: does not load the ${code} catalogue`);
    }
    // The shell renders the sidebar and topbar; a page that forgets it has no
    // navigation and no language switcher at all.
    assert.ok(text.includes('/static/shell.js'), `${file}: must load shell.js`);
    assert.ok(/<html[^>]*\sdata-i18n-doc-title="/.test(text), `${file}: needs a translated <title> key`);
  }
});

// ---- The vendored font -----------------------------------------------------

/** Enough of pg and ioredis to let the app boot; only static routes are asked for. */
function quietDeps() {
  const pg = new Proxy({}, { get: () => async () => ({ rows: [] }) });
  const redis = {
    async get() { return null; },
    async smembers() { return []; },
    async scan() { return ['0', []]; },
    async mget() { return []; },
    async ping() { return 'PONG'; },
    async rpush() { return 1; },
    duplicate() { return { async blpop() { return null; }, async quit() {} }; },
    async quit() {},
  };
  return { pg, redis, logger: false };
}

/** Every url() the stylesheet points at, decoded back to a path on disk. */
function stylesheetAssets() {
  const css = readFileSync(join(WEB, 'static', 'app.css'), 'utf8');
  return [...new Set([...css.matchAll(/url\(['"]?(\/static\/[^'")]+)['"]?\)/g)].map((m) => m[1]))];
}

test('every asset the stylesheet references is actually on disk', () => {
  const assets = stylesheetAssets();
  assert.ok(assets.length > 0, 'expected app.css to reference at least the Persian font');
  for (const url of assets) {
    const file = join(WEB, decodeURIComponent(url.replace('/static/', 'static/')));
    assert.ok(existsSync(file), `app.css points at ${url}, which is not in web/`);
  }
});

test('the server serves those assets, with a cache lifetime worth having', async () => {
  const app = await buildApp(quietDeps());
  try {
    for (const url of stylesheetAssets()) {
      const res = await app.inject({ method: 'GET', url });
      // A 500 here is the `setHeaders` signature being wrong: @fastify/static
      // hands it the Fastify reply, and calling a raw-response method on that
      // throws inside the send pipeline for every static file, not just fonts.
      assert.equal(res.statusCode, 200, `${url} answered ${res.statusCode}`);
      if (url.endsWith('.woff2')) {
        assert.match(res.headers['content-type'], /font\/woff2/, `${url} served as the wrong type`);
        assert.match(res.headers['cache-control'] || '', /immutable/,
          `${url} is a hashless 100KB download; it needs a long cache lifetime`);
      }
    }
  } finally {
    await app.close();
  }
});

test('the Persian locale asks for a face the page actually ships', () => {
  const css = readFileSync(join(WEB, 'static', 'app.css'), 'utf8');
  const declared = [...css.matchAll(/@font-face\s*{[^}]*font-family:\s*'([^']+)'/g)].map((m) => m[1]);
  const fa = catalogues.fa;
  assert.ok(fa, 'the Persian catalogue should exist');
  for (const key of ['font', 'monoFont']) {
    const first = String(fa[key] || '').split(',')[0].replaceAll("'", '').trim();
    assert.ok(fa[key], `fa.${key} must name a stack`);
    // The first name in --sans is the one that decides how Persian looks; if
    // it is not shipped, the page is back to hoping the reader has it.
    if (key === 'font') {
      assert.ok(declared.includes(first), `fa.font leads with ${first}, which no @font-face declares`);
    }
    assert.ok(fa[key].includes('Vazirmatn'), `fa.${key} should fall back to the shipped face`);
  }
});
