'use strict';

// Private access (ACCESS_TOKEN): unit tests for the token rules and HTTP tests with the real server.
// Sites are stubbed with saved XHamster pages; requests to 127.0.0.1 use the real fetch.

const { test, before, after } = require('node:test');
const assert = require('node:assert').strict;
const fs = require('node:fs');
const path = require('node:path');

const serveHTTP = require('../server-sdk');
const addonInterface = require('../addon');
const { validateAccessToken, MIN_TOKEN_LENGTH } = require('../lib/access');

const TOKEN = 'k3J9xQ2mZ8vB1nL5tR7yW4cD6fG0hA_-'; // 32 URL-safe characters (test value only)

const fixture = (...parts) => fs.readFileSync(path.join(__dirname, 'fixtures', ...parts), 'utf8');
const realFetch = global.fetch;
const page = (body) => ({ ok: true, status: 200, text: async () => body });

async function stubbedFetch(url, options) {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1')) return realFetch(url, options);
  if (u.startsWith('https://xhamster.com/newest')) return page(fixture('xhamster', 'listing.html'));
  if (u.startsWith('https://xhamster.com/videos/')) return page(fixture('xhamster', 'video-b.html'));
  return { ok: false, status: 404, text: async () => 'not stubbed' };
}

test('a good token is accepted and bad ones are rejected with an explanation', () => {
  assert.equal(validateAccessToken(TOKEN), TOKEN);
  assert.equal(TOKEN.length >= MIN_TOKEN_LENGTH, true);
  for (const bad of ['', 'short', 'a'.repeat(MIN_TOKEN_LENGTH - 1), `${'a'.repeat(30)}/x`, `${'a'.repeat(30)} x`, `${'a'.repeat(30)}?x`, undefined, null, 42]) {
    assert.throws(() => validateAccessToken(bad), /ACCESS_TOKEN must be at least/, String(bad));
  }
});

test('serveHTTP refuses to start with a weak token', async () => {
  await assert.rejects(
    async () => serveHTTP(addonInterface, { port: 0, host: '127.0.0.1', accessToken: 'weak' }),
    /ACCESS_TOKEN must be at least/
  );
});

let server;
let base;
let startupLog = '';
const get = (p) => realFetch(base + p);

before(async () => {
  global.fetch = stubbedFetch;
  const originalLog = console.log;
  console.log = (...parts) => { startupLog += parts.join(' ') + '\n'; };
  try {
    const started = await serveHTTP(addonInterface, { port: 0, host: '127.0.0.1', accessToken: TOKEN });
    server = started.server;
  } finally {
    console.log = originalLog;
  }
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  global.fetch = realFetch;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test('the startup message does not print the token', () => {
  assert.ok(startupLog.includes('<ACCESS_TOKEN>'), startupLog);
  assert.ok(!startupLog.includes(TOKEN), 'the token was printed');
});

test('/health stays open without the token', async () => {
  const res = await get('/health');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'ok');
});

test('everything else is 404 without the token or with a wrong one', async () => {
  const wrongSameLength = 'X'.repeat(TOKEN.length);
  const wrongPrefix = TOKEN.slice(0, -1);
  const paths = [
    '/',
    '/manifest.json',
    '/catalog/movie/eporner.json',
    `/${encodeURIComponent('https://xhamster.com/videos/x-xhAbCdE')}`,
    `/${wrongSameLength}/manifest.json`,
    `/${wrongPrefix}/manifest.json`,
    `/${TOKEN}x/manifest.json`,
    `/${TOKEN.toLowerCase()}/manifest.json`,
  ];
  for (const p of paths) {
    const res = await get(p);
    assert.equal(res.status, 404, p);
    await res.arrayBuffer();
  }
});

test('the manifest is served under /<token>/ and keeps working with a query string', async () => {
  for (const p of [`/${TOKEN}/manifest.json`, `/${TOKEN}/manifest.json?x=1`]) {
    const res = await get(p);
    assert.equal(res.status, 200, p);
    assert.equal((await res.json()).id, addonInterface.manifest.id);
  }
});

test('the landing page is served under /<token>/', async () => {
  for (const p of [`/${TOKEN}`, `/${TOKEN}/`]) {
    const res = await get(p);
    assert.equal(res.status, 200, p);
    assert.match(res.headers.get('content-type'), /text\/html/);
    await res.arrayBuffer();
  }
});

test('catalog, meta and stream requests work under /<token>/', async () => {
  const catalog = await get(`/${TOKEN}/catalog/movie/${encodeURIComponent('xhamster.hd+')}.json`);
  assert.equal(catalog.status, 200);
  assert.ok((await catalog.json()).metas.length > 0);

  const id = 'https://xhamster.com/videos/fixture-xhAbCdE';
  const meta = await get(`/${TOKEN}/meta/movie/${encodeURIComponent(id)}.json`);
  assert.equal(meta.status, 200);
  assert.ok((await meta.json()).meta.name);

  const stream = await get(`/${TOKEN}/stream/movie/${encodeURIComponent(id)}.json`);
  assert.equal(stream.status, 200);
  assert.ok((await stream.json()).streams.length > 0);
});
