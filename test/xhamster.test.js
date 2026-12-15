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
// throw on this page ("Unexpected non-whitespace character after JSON"). The page also preloads its
// HLS playlist, which is the only stream XHamster offers (since 2026-12-13).
test('video page parses and exposes its HLS playlist (saved live page from 2026-11-30)', () => {
  const provider = create();
  const id = 'https://xhamster.com/videos/fixture';
  const meta = provider.parseVideoPage({ id, html: fixture('video-b.html') });
  assert.equal(meta.id, id);
  assert.ok(meta.name && meta.name.length > 0, 'missing title');
  assert.match(meta.extra.hlsUrl, /^https:\/\/[\w.-]+\.xhmediacdn\.com\/.+\.m3u8$/);
  assert.equal(meta.extra.mp4Sources, undefined, 'MP4 links are not used any more');
});

test('getStreams offers only the HLS playlist, as a direct link', async () => {
  const provider = create();
  const meta = provider.parseVideoPage({
    id: 'https://xhamster.com/videos/fixture',
    html: fixture('video-b.html'),
  });
  // The saved page has download links and a video tag too (found in real HTML); none of them is offered.
  assert.deepEqual(await provider.getStreams(meta), {
    streams: [{ type: 'movie', url: meta.extra.hlsUrl, name: 'HLS (auto)' }],
  });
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

// A page without a preloaded HLS playlist only carries encoded player sources. The meta page must still
// load; there is simply nothing to play (the encoded sources are not used).
test('a page with only encoded player sources still parses, with no streams', async () => {
  const provider = create();
  const html = 'window.initials={"videoEntity":{"title":"t"},"xplayerSettings":{"sources":{"hls":{"h264":{"url":"0a1b2c"}}}}};';
  const meta = provider.parseVideoPage({ id: 'https://xhamster.com/videos/x', html });
  assert.equal(meta.name, 't');
  assert.equal(meta.extra.hlsUrl, undefined);

  const original = console.warn;
  const warnings = [];
  console.warn = (line) => warnings.push(line);
  try {
    assert.deepEqual(await provider.getStreams(meta), { streams: [] });
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no HLS playlist/);
});

// The page preloads its HLS master playlist in the <head>: all qualities, no Referer needed (live check
// 2026-12-12). The links below are scrubbed: test key, documentation IP.
const HLS_LINK = 'https://video-am.xhmediacdn.com/key=TESTKEY/data=203.0.113.7/000/000/master.m3u8';
const HLS_PRELOAD = `<link rel="preload" href="${HLS_LINK}" as="fetch">`;
const MP4_LINK = 'https://video5.xhmediacdn.com/key=TESTKEY,end=1893456000,limit=3/data=203.0.113.7-dvp/referer=force,.xhcdn.com,.xhamster.com/speed=0/000/000/000/480p.h264.mp4';
const pageWith = ({ head = '', body = '', initials = {} } = {}) =>
  `<html><head>${head}</head><body>${body}<script>window.initials=${JSON.stringify({ videoModel: { title: 't' }, ...initials })};</script></body></html>`;
const PAGE_ID = 'https://xhamster.com/videos/x-xhAbCdE';
const DOWNLOAD_LINKS = { downloadDropdownComponent: { sources: { mp4: { '720p': 'https://cdn.example.com/720.mp4' } } } };

test('the preloaded HLS playlist is the only stream, even when the page also has MP4 links', async () => {
  const provider = create();
  const html = pageWith({ head: HLS_PRELOAD, body: `<video src="${MP4_LINK}"></video>`, initials: DOWNLOAD_LINKS });
  const meta = provider.parseVideoPage({ id: PAGE_ID, html });
  assert.equal(meta.extra.hlsUrl, HLS_LINK);
  assert.deepEqual(await provider.getStreams(meta), {
    streams: [{ type: 'movie', url: HLS_LINK, name: 'HLS (auto)' }],
  });
});

test('a page without an HLS playlist has no streams, even with download links and a video tag', async () => {
  const provider = create();
  const html = pageWith({ body: `<video src="${MP4_LINK}"></video>`, initials: DOWNLOAD_LINKS });
  const meta = provider.parseVideoPage({ id: PAGE_ID, html });
  assert.equal(meta.extra.hlsUrl, undefined);

  const original = console.warn;
  const warnings = [];
  console.warn = (line) => warnings.push(line);
  try {
    assert.deepEqual(await provider.getStreams(meta), { streams: [] });
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
});

// The link is found by scanning the page text, not a DOM: on real pages a DOM query did not see a tag that
// the text scan finds (server log 2026-12-12), so quoting styles and wrappers must not matter.
test('the playlist link is found with single quotes, no quotes, escaped entities and escaped slashes', () => {
  const provider = create();
  const withQuery = 'https://video-am.xhmediacdn.com/a/master.m3u8?x=1&y=2';
  const heads = [
    `<link rel='preload' href='${HLS_LINK}' as='fetch'>`,
    `<link rel=preload href=${HLS_LINK} as=fetch>`,
    `<link rel="preload" as="fetch" href="${withQuery.replace('&', '&amp;')}">`,
    `<link rel="preload" href="${HLS_LINK.replace(/\//g, '\\/')}" as="fetch">`,
  ];
  const expected = [HLS_LINK, HLS_LINK, withQuery, HLS_LINK];
  heads.forEach((head, i) => {
    const meta = provider.parseVideoPage({ id: PAGE_ID, html: pageWith({ head }) });
    assert.equal(meta.extra.hlsUrl, expected[i], head);
  });
});

test('the playlist link is found even where a DOM parser would not see it (<noscript>, <template>)', () => {
  const provider = create();
  for (const wrapper of ['noscript', 'template']) {
    const html = pageWith({ body: `<${wrapper}>${HLS_PRELOAD}</${wrapper}>` });
    const meta = provider.parseVideoPage({ id: PAGE_ID, html });
    assert.equal(meta.extra.hlsUrl, HLS_LINK, wrapper);
  }
});

test('only a preload link to a playlist on the CDN counts as the HLS playlist', () => {
  const provider = create();
  const head = [
    `<link rel="prefetch" href="${HLS_LINK}">`,
    '<link rel="preload" href="https://thumb-v1.xhmediacdn.com/t/master.m3u8" as="fetch">',
    '<link rel="preload" href="https://cdn.example.com/a/master.m3u8" as="fetch">',
    '<link rel="preload" href="http://video-am.xhmediacdn.com/a/master.m3u8" as="fetch">',
    '<link rel="preload" href="https://video-am.xhmediacdn.com/a/video.mp4" as="fetch">',
    `<link rel="stylesheet" href="${HLS_LINK}">`,
  ].join('');
  const meta = provider.parseVideoPage({ id: PAGE_ID, html: pageWith({ head }) });
  assert.equal(meta.extra.hlsUrl, undefined);
});

// A playlist link inside window.initials (related-video banners) belongs to other videos and is not taken.
test('a playlist link that only appears inside window.initials is ignored', () => {
  const provider = create();
  const initials = { xplayerPluginSettings: { banner: { bannerHtml: HLS_PRELOAD } } };
  const meta = provider.parseVideoPage({ id: PAGE_ID, html: pageWith({ initials }) });
  assert.equal(meta.extra.hlsUrl, undefined);
});

test('a page with nothing playable logs what it does contain, as counts only', async () => {
  const provider = create();
  const head = '<link rel="preload" href="https://cdn.example.com/a.m3u8">'
    + '<link rel="preload" as="style" href="https://cdn.example.com/a.css">';
  const meta = provider.parseVideoPage({ id: PAGE_ID, html: pageWith({ head }) });
  assert.deepEqual(meta.extra.pageHints, { preloadLinks: 2, playlistLinks: 1 });

  const original = console.warn;
  const warnings = [];
  console.warn = (line) => warnings.push(line);
  try {
    assert.deepEqual(await provider.getStreams(meta), { streams: [] });
  } finally {
    console.warn = original;
  }
  assert.deepEqual(JSON.parse(warnings[0]).pageHints, { preloadLinks: 2, playlistLinks: 1 });
});

test('a /shorts/ page without videoEntity still gives a meta with a URL-derived title and no streams', () => {
  const provider = create();
  const id = 'https://xhamster.com/shorts/double-feature-crush-boyfriend-stepfather-xhmVdoy';
  const meta = provider.parseVideoPage({ id, html: 'window.initials={"shortsComponent":{}};' });
  assert.equal(meta.name, 'double feature crush boyfriend stepfather');
  assert.equal(meta.extra.hlsUrl, undefined);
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
