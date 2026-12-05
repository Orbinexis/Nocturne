'use strict';

const { test } = require('node:test');
const assert = require('node:assert').strict;

const { isValidMeta, isPlayableStream, sanitizeStreams, sanitizeCatalog } = require('../lib/validate');

// The validators log a warning when they drop something; keep the test output quiet.
function quiet(fn) {
  const original = console.warn;
  const lines = [];
  console.warn = (line) => lines.push(line);
  try {
    return { result: fn(), lines };
  } finally {
    console.warn = original;
  }
}

test('a meta is valid when it is empty or has an id and a name', () => {
  assert.equal(isValidMeta({}), true);
  assert.equal(isValidMeta({ id: 'https://x.example/v/1', name: 'Title', type: 'movie' }), true);
  assert.equal(isValidMeta({ id: 'https://x.example/v/1' }), false, 'no name');
  assert.equal(isValidMeta({ name: 'Title' }), false, 'no id');
  assert.equal(isValidMeta({ id: 'x', name: '   ' }), false, 'blank name');
  assert.equal(isValidMeta({ id: 'x', name: undefined, videoPageUrl: 'https://x.example/' }), false);
  assert.equal(isValidMeta(null), false);
  assert.equal(isValidMeta(undefined), false);
  assert.equal(isValidMeta('meta'), false);
});

test('only http(s) URLs count as playable streams', () => {
  assert.equal(isPlayableStream({ url: 'https://cdn.example.com/a.mp4' }), true);
  assert.equal(isPlayableStream({ url: 'http://cdn.example.com/a.mp4' }), true);
  assert.equal(isPlayableStream({ url: undefined, name: 'x' }), false);
  assert.equal(isPlayableStream({ url: '/relative/a.mp4' }), false);
  assert.equal(isPlayableStream({ url: 'javascript:alert(1)' }), false);
  assert.equal(isPlayableStream(null), false);
});

test('sanitizeStreams drops streams without a usable URL and keeps the rest', () => {
  const good = { type: 'movie', url: 'https://cdn.example.com/a.mp4', name: '720p' };
  const { result, lines } = quiet(() =>
    sanitizeStreams({ streams: [good, { type: 'movie', name: 'OnlyPorn HD' }, null] })
  );
  assert.deepEqual(result, { streams: [good] });
  assert.equal(lines.length, 1);
});

test('sanitizeStreams leaves a clean response alone and passes non-responses through', () => {
  const clean = { streams: [{ url: 'https://cdn.example.com/a.mp4' }] };
  const { result, lines } = quiet(() => sanitizeStreams(clean));
  assert.deepEqual(result, clean);
  assert.equal(lines.length, 0);
  assert.equal(sanitizeStreams(undefined), undefined);
  assert.deepEqual(sanitizeStreams({}), {});
});

test('sanitizeCatalog drops entries without an id or a name', () => {
  const good = { id: 'https://x.example/v/1', type: 'movie', name: 'Title' };
  const { result, lines } = quiet(() =>
    sanitizeCatalog({ metas: [good, { id: 'https://x.example/v/2', type: 'movie' }, { name: 'no id' }, null] })
  );
  assert.deepEqual(result, { metas: [good] });
  assert.equal(lines.length, 1);
});
