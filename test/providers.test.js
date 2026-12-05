'use strict';

// Phase Five, generic contract tests run against EVERY registered provider: empty, malformed and
// bot-challenge pages, HTTP errors, timeouts and ids the provider does not own must produce
// empty answers, never exceptions. Provider-specific parsing is covered by the per-provider
// test files that use saved live pages; SpankBang and Sxyprn are blocked by a Cloudflare
// challenge on the test network, so for them only these generic tests (plus the saved challenge
// pages) exist and their real parsers are untested.

const { test } = require('node:test');
const assert = require('node:assert').strict;
const fs = require('node:fs');
const path = require('node:path');

const { catalogs } = require('../catalog');
const { loadProvider } = require('../provider');

const challengePages = ['spankbang-challenge.html', 'sxyprn-challenge.html'].map((file) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'blocked', file), 'utf8')
);

// One entry per registered provider, with one of its catalog ids.
const registered = new Map();
for (const c of catalogs) {
  const provider = loadProvider(c.id);
  if (!registered.has(provider.getName())) {
    registered.set(provider.getName(), { provider, catalogId: c.id });
  }
}

async function withFetch(stub, fn) {
  const saved = { fetch: global.fetch, info: console.info, warn: console.warn, error: console.error };
  global.fetch = stub;
  console.info = () => {};
  console.warn = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    global.fetch = saved.fetch;
    console.info = saved.info;
    console.warn = saved.warn;
    console.error = saved.error;
  }
}

const respond = (status, body) => async () => ({ ok: status < 400, status, text: async () => body });
const timeout = async () => {
  const error = new Error('The operation was aborted due to timeout');
  error.name = 'TimeoutError';
  throw error;
};

test('every registered provider is covered by these tests', () => {
  assert.ok(registered.size >= 6, `only ${registered.size} providers registered`);
});

for (const [name, { provider, catalogId }] of registered) {
  test(`${name}: empty, malformed and bot-challenge pages give an empty catalog`, () => {
    for (const html of ['', '<html></html>', 'not html at all', ...challengePages]) {
      assert.deepEqual(provider.getCatalogMetas(html), [], `entries returned for: ${html.slice(0, 40)}`);
    }
  });

  test(`${name}: handleCatalog survives HTTP errors, malformed pages, challenges and timeouts`, async () => {
    const stubs = {
      'HTTP 500': respond(500, 'Internal Server Error'),
      'malformed page': respond(200, '<html><body><div>unexpected</div>'),
      'challenge page': respond(403, challengePages[0]),
      timeout,
    };
    for (const [label, stub] of Object.entries(stubs)) {
      const result = await withFetch(stub, () =>
        provider.handleCatalog({ type: 'movie', id: catalogId, extra: {} })
      );
      assert.deepEqual(result, { metas: [] }, label);
    }
  });

  test(`${name}: ids and types it does not own get empty answers`, async () => {
    assert.deepEqual(await provider.handleMeta({ type: 'movie', id: 'tt0111161' }), { meta: {} });
    assert.deepEqual(await provider.handleMeta({ type: 'series', id: catalogId }), { meta: {} });
    assert.deepEqual(await provider.handleStream({ type: 'movie', id: 'https://evil.example/x' }), { streams: [] });
    assert.deepEqual(await provider.handleStream({ type: 'series', id: catalogId }), { streams: [] });
    assert.deepEqual(await provider.handleCatalog({ type: 'series', id: catalogId, extra: {} }), { metas: [] });
    assert.deepEqual(await provider.handleCatalog({ type: 'movie', id: 'another-provider', extra: {} }), { metas: [] });
  });
}
