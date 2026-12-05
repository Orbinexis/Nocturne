'use strict';

const { test } = require('node:test');
const assert = require('node:assert').strict;

const { safeHandler } = require('../lib/safe-handler');

// The handler logs failures with console.error; silence it so test output stays readable.
function quiet(fn) {
  return async (...args) => {
    const original = console.error;
    const lines = [];
    console.error = (line) => lines.push(line);
    try {
      return { result: await fn(...args), lines };
    } finally {
      console.error = original;
    }
  };
}

test('passes a normal response through unchanged', async () => {
  const handler = safeHandler('catalog', () => ({ metas: [] }), async () => ({ metas: [{ id: 'a' }] }));
  assert.deepEqual(await handler({ id: 'x' }), { metas: [{ id: 'a' }] });
});

test('a throwing handler yields the fallback and one structured log line', async () => {
  const handler = safeHandler('meta', () => ({ meta: {} }), async () => {
    throw new Error('boom');
  });
  const { result, lines } = await quiet(handler)({ type: 'movie', id: 'https://xhamster.com/videos/x' });
  assert.deepEqual(result, { meta: {} });
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.handler, 'meta');
  assert.equal(entry.id, 'https://xhamster.com/videos/x');
  assert.equal(entry.message, 'boom');
});

test('an undefined response yields the fallback', async () => {
  const handler = safeHandler('stream', () => ({ streams: [] }), async () => undefined);
  const { result, lines } = await quiet(handler)({ id: 'x' });
  assert.deepEqual(result, { streams: [] });
  assert.equal(lines.length, 1);
});

test('a response with the wrong shape is treated as a failure when isValid says so', async () => {
  const handler = safeHandler(
    'meta',
    () => ({ meta: {} }),
    async () => ({ meta: undefined }),
    (response) => response.meta !== null && typeof response.meta === 'object'
  );
  const { result, lines } = await quiet(handler)({ type: 'movie', id: 'x' });
  assert.deepEqual(result, { meta: {} });
  assert.equal(lines.length, 1);
});

test('a response with the right shape passes isValid', async () => {
  const handler = safeHandler(
    'stream',
    () => ({ streams: [] }),
    async () => ({ streams: [{ url: 'https://cdn.example.com/a.mp4' }] }),
    (response) => Array.isArray(response.streams)
  );
  assert.deepEqual(await handler({ id: 'x' }), { streams: [{ url: 'https://cdn.example.com/a.mp4' }] });
});

test('each failure gets a fresh fallback object', async () => {
  const handler = safeHandler('catalog', () => ({ metas: [] }), async () => {
    throw new Error('boom');
  });
  const { result: first } = await quiet(handler)({ id: 'x' });
  first.metas.push('mutated');
  const { result: second } = await quiet(handler)({ id: 'x' });
  assert.deepEqual(second, { metas: [] });
});
