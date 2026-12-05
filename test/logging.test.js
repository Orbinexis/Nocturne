'use strict';

const { test } = require('node:test');
const assert = require('node:assert').strict;

const Provider = require('../provider/provider');

test('redactUrl removes the query string and fragment', () => {
  assert.equal(
    Provider.redactUrl('https://cdn.example.com/a/b.m3u8?hash=SECRET&ip=1.2.3.4#frag'),
    'https://cdn.example.com/a/b.m3u8'
  );
  assert.equal(Provider.redactUrl('not a url?token=SECRET'), 'not a url');
});

// Runs fn with fetch stubbed and console captured; returns everything that was logged.
async function logsDuring(stubFetch, fn) {
  const saved = { fetch: global.fetch, info: console.info, warn: console.warn, error: console.error };
  const lines = [];
  const grab = (...parts) => lines.push(parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' '));
  global.fetch = stubFetch;
  console.info = grab;
  console.warn = grab;
  console.error = grab;
  try {
    await fn();
  } finally {
    global.fetch = saved.fetch;
    console.info = saved.info;
    console.warn = saved.warn;
    console.error = saved.error;
  }
  return lines;
}

const SIGNED = 'https://cdn.example.com/master.m3u8?hash=SECRET&ip=1.2.3.4';

test('fetchHtml logs a successful request without the query string', async () => {
  const lines = await logsDuring(
    async () => ({ ok: true, status: 200, text: async () => 'ok' }),
    () => Provider.create().fetchHtml(SIGNED)
  );
  assert.ok(lines.length >= 1);
  for (const line of lines) {
    assert.ok(!/SECRET|1\.2\.3\.4/.test(line), `leaked in log line: ${line}`);
  }
});

test('fetchHtml logs a non-OK status and a network error without the query string', async () => {
  const warnLines = await logsDuring(
    async () => ({ ok: false, status: 403, text: async () => 'no' }),
    () => Provider.create().fetchHtml(SIGNED)
  );
  assert.ok(warnLines.some((l) => l.includes('non-OK response')));

  const errorLines = await logsDuring(
    async () => {
      const error = new TypeError('fetch failed');
      error.cause = { code: 'ENOTFOUND' };
      throw error;
    },
    () => Provider.create().fetchHtml(SIGNED)
  );
  assert.ok(errorLines.some((l) => l.includes('ENOTFOUND')));
  for (const line of [...warnLines, ...errorLines]) {
    assert.ok(!/SECRET|1\.2\.3\.4/.test(line), `leaked in log line: ${line}`);
  }
});
