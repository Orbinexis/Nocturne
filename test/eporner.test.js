'use strict';

// Eporner is the regression-control provider: these tests pin down the behaviour that
// currently works so that shared-code changes cannot silently break it.

const { test } = require('node:test');
const assert = require('node:assert').strict;
const fs = require('node:fs');
const path = require('node:path');

const create = require('../provider/eporner');

const fixture = (name) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'eporner', name), 'utf8');

test('catalog page yields absolute ids that the provider claims', () => {
  const provider = create();
  const metas = provider.getCatalogMetas(fixture('listing.html'));
  assert.ok(metas.length > 0, 'no catalog entries parsed from the saved listing page');
  for (const m of metas) {
    assert.match(m.id, /^https:\/\/www\.eporner\.com\/video-/, m.id);
    assert.ok(provider.activate(m.id), `provider does not claim ${m.id}`);
  }
});

test('video page exposes title, player hash and video id (saved live page from 2026-11-29)', () => {
  const provider = create();
  const id = 'https://www.eporner.com/video-fixture/some-title/';
  const meta = provider.parseVideoPage({ id, html: fixture('video.html') });
  assert.equal(meta.id, id);
  assert.ok(meta.name && meta.name.length > 0, 'missing title');
  assert.match(String(meta.extra.hash), /^[0-9a-f]{32}$/, 'player hash missing or malformed');
  assert.ok(meta.extra.videoId, 'player video id missing');
  assert.equal(meta.extra.deleted, false, 'a page with a player hash is never a deleted video');
});

test('hash() is the documented 4x8 hex chunk base-36 transform', () => {
  const provider = create();
  assert.equal(provider.hash('00000000000000000000000000000000'), '0000');
});

test('mp4-only sources become stream objects', () => {
  const provider = create();
  const result = provider.selectSources({
    mp4: { a: { src: 'https://cdn.example.com/a.mp4', labelShort: '720p' } },
  });
  assert.deepEqual(result, {
    streams: [{ url: 'https://cdn.example.com/a.mp4', name: '720p', type: 'movie' }],
  });
});

test('no usable sources give an empty stream list', () => {
  const provider = create();
  assert.deepEqual(provider.selectSources({}), { streams: [] });
});

// Videos removed for a copyright claim keep a normal-looking page (title, description) without the player
// (seen 2026-12-13). There is nothing to play: no exception, one clear warning, no streams.
const DELETED_ID = 'https://www.eporner.com/video-fixture/some-title/';
const withoutPlayer = (body) => `<html><head><title>Some video - EPORNER</title>
<meta property="og:title" content="Some video - EPORNER"></head><body>${body}</body></html>`;

async function streamsOf(provider, html) {
  const meta = provider.parseVideoPage({ id: DELETED_ID, html });
  const original = console.warn;
  const warnings = [];
  console.warn = (line) => warnings.push(line);
  try {
    return { meta, result: await provider.getStreams(meta), warnings };
  } finally {
    console.warn = original;
  }
}

test('a deleted video gives no streams and a clear warning, not an exception', async () => {
  const provider = create();
  const html = withoutPlayer('<h1>Video has been deleted</h1><p>File has been removed due to copyright owner request.</p>');
  const { meta, result, warnings } = await streamsOf(provider, html);
  assert.equal(meta.extra.deleted, true);
  assert.deepEqual(result, { streams: [] });
  assert.equal(warnings.length, 1);
  assert.match(JSON.parse(warnings[0]).message, /has been deleted on the site/);
});

test('a page without a player hash and without a removal notice gives no streams and a generic warning', async () => {
  const provider = create();
  const { meta, result, warnings } = await streamsOf(provider, withoutPlayer('<p>Some other page</p>'));
  assert.equal(meta.extra.deleted, false);
  assert.deepEqual(result, { streams: [] });
  assert.equal(warnings.length, 1);
  assert.match(JSON.parse(warnings[0]).message, /no EP\.video\.player\.hash/);
});

test('an empty page (a failed fetch) takes the same path without throwing', async () => {
  const provider = create();
  const { result, warnings } = await streamsOf(provider, '');
  assert.deepEqual(result, { streams: [] });
  assert.equal(warnings.length, 1);
});

test('a page that has a player hash is not treated as deleted, even if the word appears in it', () => {
  const provider = create();
  const html = withoutPlayer("<p>comment: my upload was removed once</p><script>EP.video.player.hash = '0123456789abcdef0123456789abcdef';\nEP.video.player.vid = 'abc';</script>");
  const meta = provider.parseVideoPage({ id: DELETED_ID, html });
  assert.equal(meta.extra.hash, '0123456789abcdef0123456789abcdef');
  assert.equal(meta.extra.videoId, 'abc');
  assert.equal(meta.extra.deleted, false);
});
