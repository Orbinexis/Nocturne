'use strict';

const { test } = require('node:test');
const assert = require('node:assert').strict;
const fs = require('node:fs');
const path = require('node:path');

const create = require('../provider/xhamster');

const fixture = (name) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'xhamster', name), 'utf8');

test('catalog page yields absolute ids that the provider claims', () => {
  const provider = create();
  const metas = provider.getCatalogMetas(fixture('listing.html'));
  assert.ok(metas.length > 0, 'no catalog entries parsed from the saved listing page');
  for (const m of metas) {
    // The listing also contains /shorts/ entries (short clips); see the shortsProbe step of the
    // diagnostic for whether their pages parse.
    assert.match(m.id, /^https:\/\/xhamster\.com\/(videos|shorts)\//, m.id);
    assert.ok(provider.activate(m.id), `provider does not claim ${m.id}`);
    assert.ok(m.name, `entry without a name: ${m.id}`);
  }
});

// Regression test for the "Failed to load" bug: the previous greedy regex made JSON.parse
// throw on this page ("Unexpected non-whitespace character after JSON").
test('video page parses and exposes plain MP4 sources (saved live page from 2026-11-30)', () => {
  const provider = create();
  const id = 'https://xhamster.com/videos/fixture';
  const meta = provider.parseVideoPage({ id, html: fixture('video-b.html') });
  assert.equal(meta.id, id);
  assert.ok(meta.name && meta.name.length > 0, 'missing title');

  const sources = meta.extra.mp4Sources;
  assert.ok(sources.length > 0, 'no MP4 sources found in downloadDropdownComponent');
  for (const s of sources) {
    assert.match(s.quality, /^\d+p$/, s.quality);
    assert.match(s.url, /^https:\/\//, s.url);
  }
  const heights = sources.map((s) => parseInt(s.quality, 10));
  assert.deepEqual(heights, [...heights].sort((a, b) => b - a), 'sources are not highest-first');
});

test('getStreams turns the MP4 sources into stream objects, highest quality first', async () => {
  const provider = create();
  const meta = provider.parseVideoPage({
    id: 'https://xhamster.com/videos/fixture',
    html: fixture('video-b.html'),
  });
  const { streams } = await provider.getStreams(meta);
  assert.equal(streams.length, meta.extra.mp4Sources.length);
  for (const [i, s] of streams.entries()) {
    assert.equal(s.type, 'movie');
    assert.equal(s.name, meta.extra.mp4Sources[i].quality);
    assert.equal(s.url, meta.extra.mp4Sources[i].url);
  }
});

test('extractMp4Sources sorts by height and ignores values that are not https URLs', () => {
  const provider = create();
  const json = {
    downloadDropdownComponent: {
      sources: {
        mp4: {
          '240p': 'https://cdn.example.com/240.mp4',
          '1080p': 'https://cdn.example.com/1080.mp4',
          '720p': 'https://cdn.example.com/720.mp4',
          '480p': 'http://cdn.example.com/480.mp4',
          '144p': 'not a url',
          '360p': 42,
        },
      },
    },
  };
  assert.deepEqual(provider.extractMp4Sources(json), [
    { quality: '1080p', url: 'https://cdn.example.com/1080.mp4' },
    { quality: '720p', url: 'https://cdn.example.com/720.mp4' },
    { quality: '240p', url: 'https://cdn.example.com/240.mp4' },
  ]);
  assert.deepEqual(provider.extractMp4Sources({}), []);
  assert.deepEqual(provider.extractMp4Sources(null), []);
});

test('extractInitials ignores braces inside strings and script that follows the object', () => {
  const provider = create();
  const html = 'x window.initials={"a":"}{","b":{"c":1}};window.other={"d":2};';
  assert.deepEqual(JSON.parse(provider.extractInitials(html)), { a: '}{', b: { c: 1 } });
});

test('extractInitials handles escaped quotes and whitespace around "="', () => {
  const provider = create();
  const html = 'window.initials = {"t":"say \\"}\\" now","n":[1,{"k":2}]};';
  assert.deepEqual(JSON.parse(provider.extractInitials(html)), { t: 'say "}" now', n: [1, { k: 2 }] });
});

test('a page without window.initials raises a descriptive error', () => {
  const provider = create();
  assert.throws(
    () => provider.parseVideoPage({ id: 'https://xhamster.com/videos/x', html: '<html></html>' }),
    /window\.initials not found/
  );
});

// Premium videos only carry encoded player sources. The meta page must still load; there is
// simply nothing to play (the encoded sources are deliberately not decoded).
test('a page with only encoded player sources still parses, with no streams', async () => {
  const provider = create();
  const html = 'window.initials={"videoEntity":{"title":"t"},"xplayerSettings":{"sources":{"hls":{"h264":{"url":"0a1b2c"}}}}};';
  const meta = provider.parseVideoPage({ id: 'https://xhamster.com/videos/x', html });
  assert.equal(meta.name, 't');
  assert.deepEqual(meta.extra.mp4Sources, []);

  const original = console.warn;
  const warnings = [];
  console.warn = (line) => warnings.push(line);
  try {
    assert.deepEqual(await provider.getStreams(meta), { streams: [] });
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no plain MP4 sources/);
});

test('a /shorts/ page without videoEntity still gives a meta with a URL-derived title and no streams', () => {
  const provider = create();
  const id = 'https://xhamster.com/shorts/double-feature-crush-boyfriend-stepfather-xhmVdoy';
  const meta = provider.parseVideoPage({ id, html: 'window.initials={"shortsComponent":{}};' });
  assert.equal(meta.name, 'double feature crush boyfriend stepfather');
  assert.deepEqual(meta.extra.mp4Sources, []);
});

test('a normal video page without a title is still an error', () => {
  const provider = create();
  assert.throws(
    () => provider.parseVideoPage({ id: 'https://xhamster.com/videos/x-xhAbCdE', html: 'window.initials={"a":1};' }),
    /no video title/
  );
});

test('genres come from videoTagsComponent.tags, without channels and performers', () => {
  const provider = create();
  const json = {
    videoTagsComponent: {
      tags: [
        { name: 'Some Channel', isChannel: true },
        { name: 'Some Performer', isPornstar: true },
        { name: 'Amateur', isCategory: true },
        { name: 'Outdoor', isTag: true },
        { name: 'Amateur', isCategory: true },
      ],
    },
  };
  assert.deepEqual(provider.extractGenres(json), ['Amateur', 'Outdoor']);
  assert.deepEqual(provider.extractGenres({}), []);
});

test('titleFromUrl rebuilds a readable title from the URL slug', () => {
  const provider = create();
  assert.equal(
    provider.titleFromUrl('https://xhamster.com/videos/long-drive-gets-me-horny-and-wet-xhOml1M'),
    'long drive gets me horny and wet'
  );
  assert.equal(provider.titleFromUrl(undefined), undefined);
  assert.equal(provider.titleFromUrl('/videos/'), 'videos');
});
