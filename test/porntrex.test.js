'use strict';

const { test } = require('node:test');
const assert = require('node:assert').strict;
const fs = require('node:fs');
const path = require('node:path');

const create = require('../provider/porntrex');

const fixture = (name) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'porntrex', name), 'utf8');

test('catalog page yields absolute ids that the provider claims', () => {
  const provider = create();
  const metas = provider.getCatalogMetas(fixture('listing.html'));
  assert.ok(metas.length > 0, 'no catalog entries parsed from the saved listing page');
  for (const m of metas) {
    assert.match(m.id, /^https:\/\/(www\.)?porntrex\.com\/video\//, m.id);
    assert.ok(provider.activate(m.id), `provider does not claim ${m.id}`);
  }
});

test('video page yields a title, genres and MP4 streams (saved live page from 2026-12-01)', async () => {
  const provider = create();
  const id = 'https://www.porntrex.com/video/1888347/fixture';
  const parsed = provider.parseVideoPage({ id, html: fixture('video.html') });
  assert.ok(parsed.metaResponse, 'no meta parsed');
  assert.ok(parsed.metaResponse.name && parsed.metaResponse.name.length > 0, 'missing title');

  const { streams } = await provider.getStreams(parsed);
  assert.ok(streams.length > 0, 'no streams');
  for (const s of streams) {
    assert.match(s.url, /^https:\/\/.+\.mp4/, s.url);
    assert.ok(s.name, `stream without a quality label: ${s.url}`);
    assert.equal(s.type, 'movie');
  }
});

test('a page without flashvars gives no meta and no streams', async () => {
  const provider = create();
  const parsed = provider.parseVideoPage({ id: 'https://www.porntrex.com/video/1/x', html: '<html></html>' });
  assert.deepEqual(parsed, {});
  assert.deepEqual(await provider.getStreams(parsed), { streams: [] });
  assert.deepEqual(await provider.getStreams(undefined), { streams: [] });
});

// Regression test: the shared default limit (50) turned skip=120 into page 3, skipping page 2.
test('pagination follows the observed page sizes (120 per listing page, 72 per search page)', () => {
  const provider = create();
  const list = 'https://porntrex.com/top-rated/';
  assert.equal(provider.handlePagination(list, { extra: { skip: 120 } }), '2/');
  assert.equal(provider.handlePagination(list, { extra: { skip: 240 } }), '3/');
  assert.equal(provider.handlePagination(list, { extra: { skip: 236 } }), '3/', 'a short page must not repeat a page');
  const search = 'https://porntrex.com/search/party/top-rated/';
  assert.equal(provider.handlePagination(search, { extra: { skip: 72 } }), '2/');
  assert.equal(provider.handlePagination(search, { extra: { skip: 144 } }), '3/');
  assert.equal(provider.handlePagination('https://porntrex.com/top-rated', { extra: { skip: 120 } }), '/2/');
});
