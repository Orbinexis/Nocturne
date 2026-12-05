'use strict';

const { test } = require('node:test');
const assert = require('node:assert').strict;

const Provider = require('../provider/provider');

// Runs fn with a stubbed global fetch and silenced logging, then restores both.
async function withStubbedFetch(stub, fn) {
  const original = { fetch: global.fetch, info: console.info, error: console.error, warn: console.warn };
  global.fetch = stub;
  console.info = () => {};
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    global.fetch = original.fetch;
    console.info = original.info;
    console.error = original.error;
    console.warn = original.warn;
  }
}

function reset(code) {
  const error = new TypeError('fetch failed');
  error.cause = { code };
  return error;
}

const okResponse = (body) => ({ ok: true, status: 200, text: async () => body });

test('a connection reset is retried once', async () => {
  let calls = 0;
  const html = await withStubbedFetch(
    async () => {
      calls++;
      if (calls === 1) throw reset('ECONNRESET');
      return okResponse('<html>ok</html>');
    },
    () => Provider.create().fetchHtml('https://example.com/')
  );
  assert.equal(html, '<html>ok</html>');
  assert.equal(calls, 2);
});

test('a second connection reset gives up and returns an empty page', async () => {
  let calls = 0;
  const html = await withStubbedFetch(
    async () => {
      calls++;
      throw reset('ECONNRESET');
    },
    () => Provider.create().fetchHtml('https://example.com/')
  );
  assert.equal(html, '');
  assert.equal(calls, 2);
});

test('other network errors are not retried', async () => {
  let calls = 0;
  const html = await withStubbedFetch(
    async () => {
      calls++;
      throw reset('ENOTFOUND');
    },
    () => Provider.create().fetchHtml('https://example.com/')
  );
  assert.equal(html, '');
  assert.equal(calls, 1);
});

test('a non-OK HTTP status is returned as-is, not retried', async () => {
  let calls = 0;
  const html = await withStubbedFetch(
    async () => {
      calls++;
      return { ok: false, status: 403, text: async () => 'challenge page' };
    },
    () => Provider.create().fetchHtml('https://example.com/')
  );
  assert.equal(html, 'challenge page');
  assert.equal(calls, 1);
});
