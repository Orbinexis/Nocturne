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
