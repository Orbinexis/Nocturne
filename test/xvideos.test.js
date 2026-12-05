'use strict';

const { test } = require('node:test');
const assert = require('node:assert').strict;
const fs = require('node:fs');
const path = require('node:path');

const create = require('../provider/xvideos');

const fixture = (name) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'xvideos', name), 'utf8');

test('catalog page yields absolute ids that the provider claims', () => {
  const provider = create();
  const metas = provider.getCatalogMetas(fixture('listing.html'));
  assert.ok(metas.length > 0, 'no catalog entries parsed from the saved listing page');
  for (const m of metas) {
    assert.match(m.id, /^https:\/\/www\.xvideos\.com\/video\./, m.id);
    assert.ok(provider.activate(m.id), `provider does not claim ${m.id}`);
  }
});

test('video page yields a title and an HLS playlist URL (saved live page from 2026-11-29)', () => {
  const provider = create();
  const id = 'https://www.xvideos.com/video.fixture/some_title';
  const { metaResponse, videoPageUrl } = provider.parseVideoPage({ id, html: fixture('video.html') });
  assert.ok(metaResponse.name && metaResponse.name.length > 0, 'missing title');
  assert.match(videoPageUrl, /^https:\/\/.+\.m3u8/, `unexpected playlist URL: ${videoPageUrl}`);
});

// Regression test: the old override did url.replace('hls.m3u8', '') + variantUri, which on
// 2026-11-29 produced ".../hls_low.m3u8hls-480p-ba46c.m3u8" (a URL that cannot be fetched).
test('relative variant URIs resolve against the playlist URL', () => {
  const provider = create();
  const playlistUrl = 'https://hls.example.com/TOKEN==,123/uuid/3/hls_low.m3u8';
  const streams = provider
    .parseM3u8(fixture('playlist.txt'))
    .map((s) => provider.transformStream(playlistUrl, s));
  assert.deepEqual(
    streams.map((s) => s.url),
    [
      'https://hls.example.com/TOKEN==,123/uuid/3/hls-480p-ba46c.m3u8',
      'https://hls.example.com/TOKEN==,123/uuid/3/hls-360p-4be49.m3u8',
    ]
  );
  assert.deepEqual(streams.map((s) => s.name), ['480p', '360p']);
});

test('absolute variant URIs are left untouched', () => {
  const provider = create();
  const stream = { type: 'movie', url: 'https://cdn.example.com/a/b.m3u8', name: '720p' };
  assert.deepEqual(provider.transformStream('https://other.example.com/x/master.m3u8', stream), stream);
});

test('home-listing pagination uses /new/<n>; search pagination uses &p=<n>', () => {
  const provider = create();
  assert.equal(provider.handlePagination('https://www.xvideos.com', { extra: { skip: 48 } }), '/new/1');
  assert.equal(provider.handlePagination('https://www.xvideos.com/?k=term', { extra: { skip: 25 } }), '&p=1');
  assert.equal(provider.handlePagination('https://www.xvideos.com/?k=term', { extra: { skip: 50 } }), '&p=2');
});
