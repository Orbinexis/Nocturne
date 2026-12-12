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

test('getStreams turns the MP4 sources into stream objects, highest quality first, then the HLS playlist', async () => {
  const provider = create();
  const meta = provider.parseVideoPage({
    id: 'https://xhamster.com/videos/fixture',
    html: fixture('video-b.html'),
  });
  const { streams } = await provider.getStreams(meta);
  const sources = meta.extra.mp4Sources;
  // The saved page also preloads its HLS playlist (found in real HTML, not only in the synthetic pages of
  // the tests below): it comes after the MP4 streams.
  assert.equal(streams.length, sources.length + 1);
  for (const [i, s] of streams.slice(0, sources.length).entries()) {
    assert.equal(s.type, 'movie');
    assert.equal(s.name, sources[i].quality);
    assert.equal(s.url, sources[i].url);
  }
  const playlist = streams[streams.length - 1];
  assert.equal(playlist.name, 'HLS (auto)');
  assert.equal(playlist.url, meta.extra.hlsUrl);
  assert.match(playlist.url, /^https:\/\/[\w.-]+\.xhmediacdn\.com\/.+\.m3u8$/);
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

// A page with neither download links nor a usable <video> tag only carries encoded player sources.
// The meta page must still load; there is simply nothing to play (the encoded sources are not used).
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

// Videos without download links still carry one plain MP4 in their <video> tag (live check 2026-12-12:
// a whole video at one quality, on the same CDN as the download links). The link below is scrubbed:
// test key, documentation IP.
const TAG_LINK = 'https://video5.xhmediacdn.com/key=TESTKEY,end=1893456000,limit=3/data=203.0.113.7-dvp/referer=force,.xhcdn.com,.xhamster.com/speed=0/000/000/000/480p.h264.mp4';
const pageWith = ({ head = '', body = '', initials = {} } = {}) =>
  `<html><head>${head}</head><body>${body}<script>window.initials=${JSON.stringify({ videoModel: { title: 't' }, ...initials })};</script></body></html>`;
const TAG_ID = 'https://xhamster.com/videos/x-xhAbCdE';

test('a video without download links uses the plain MP4 in its <video> tag', async () => {
  const provider = create();
  const html = pageWith({ body: `<video class="player" src="${TAG_LINK}"></video>` });
  const meta = provider.parseVideoPage({ id: TAG_ID, html });
  assert.deepEqual(meta.extra.mp4Sources, [{ quality: '480p', url: TAG_LINK }]);
  assert.equal(meta.extra.mp4Origin, 'video tag');
  assert.deepEqual(await provider.getStreams(meta), { streams: [{ type: 'movie', url: TAG_LINK, name: '480p' }] });
});

test('a <source> inside the <video> element works the same way', () => {
  const provider = create();
  const html = pageWith({ body: `<video><source src="${TAG_LINK}" type="video/mp4"></video>` });
  const meta = provider.parseVideoPage({ id: TAG_ID, html });
  assert.deepEqual(meta.extra.mp4Sources, [{ quality: '480p', url: TAG_LINK }]);
});

test('download links win over the video tag, which is then not used at all', () => {
  const provider = create();
  const initials = { downloadDropdownComponent: { sources: { mp4: { '720p': 'https://cdn.example.com/720.mp4' } } } };
  const html = pageWith({ body: `<video src="${TAG_LINK}"></video>`, initials });
  const meta = provider.parseVideoPage({ id: TAG_ID, html });
  assert.deepEqual(meta.extra.mp4Sources, [{ quality: '720p', url: 'https://cdn.example.com/720.mp4' }]);
  assert.equal(meta.extra.mp4Origin, 'download dropdown');
});

test('trailer clips, other hosts, plain http, playlists and relative links are never taken from the video tag', () => {
  const provider = create();
  const body = [
    '<video src="https://thumb-v1.xhmediacdn.com/t/trailer.mp4"></video>',
    '<video src="https://cdn.example.com/other/480p.mp4"></video>',
    '<video src="https://evilxhmediacdn.com/a/480p.mp4"></video>',
    '<video src="http://video5.xhmediacdn.com/a/480p.mp4"></video>',
    '<video src="https://video5.xhmediacdn.com/a/master.m3u8"></video>',
    '<video src="/relative/480p.mp4"></video>',
    '<video></video>',
  ].join('');
  // Related-video banners keep their own <video> markup inside the page's JSON: script text, not a tag.
  const initials = { xplayerPluginSettings: { banner: { bannerHtml: `<video src="${TAG_LINK}"></video>` } } };
  const meta = provider.parseVideoPage({ id: TAG_ID, html: pageWith({ body, initials }) });
  assert.deepEqual(meta.extra.mp4Sources, []);
});

test('the first usable video-tag link is taken, and a file name without a height is named MP4', () => {
  const provider = create();
  const body = '<video src="https://thumb-v1.xhmediacdn.com/t/trailer.mp4"></video>'
    + '<video src="https://video5.xhmediacdn.com/a/video.mp4"></video>'
    + `<video src="${TAG_LINK}"></video>`;
  const meta = provider.parseVideoPage({ id: TAG_ID, html: pageWith({ body }) });
  assert.deepEqual(meta.extra.mp4Sources, [{ quality: 'MP4', url: 'https://video5.xhmediacdn.com/a/video.mp4' }]);
});

// The video tag is found by scanning the page text, not a DOM: on real pages a DOM query did not see it
// (server log 2026-12-12), so it must also be found inside <noscript> and <template>.
test('the video tag is found even where a DOM parser would not see it (<noscript>, <template>)', () => {
  const provider = create();
  for (const wrapper of ['noscript', 'template']) {
    const html = pageWith({ body: `<${wrapper}><video src="${TAG_LINK}"></video></${wrapper}>` });
    const meta = provider.parseVideoPage({ id: TAG_ID, html });
    assert.deepEqual(meta.extra.mp4Sources, [{ quality: '480p', url: TAG_LINK }], wrapper);
  }
});

test('single-quoted, unquoted and entity-escaped attributes give the link too', () => {
  const provider = create();
  const plain = 'https://video5.xhmediacdn.com/a/480p.mp4?x=1&y=2';
  const bodies = [
    `<video src='${TAG_LINK}'></video>`,
    `<video controls src=${TAG_LINK}></video>`,
    `<video src="${plain.replace('&', '&amp;')}"></video>`,
    `<video data-x="1" src="${TAG_LINK.replace(/\//g, '\\/')}"></video>`,
  ];
  const expected = [TAG_LINK, TAG_LINK, plain, TAG_LINK];
  bodies.forEach((body, i) => {
    const meta = provider.parseVideoPage({ id: TAG_ID, html: pageWith({ body }) });
    assert.equal(meta.extra.mp4Sources.length, 1, body);
    assert.equal(meta.extra.mp4Sources[0].url, expected[i], body);
  });
});

// The page preloads its HLS master playlist in the <head>: all qualities, no Referer needed (live check
// 2026-12-12). The link below is scrubbed: test key, documentation IP.
const HLS_LINK = 'https://video-am.xhmediacdn.com/key=TESTKEY/data=203.0.113.7/000/000/master.m3u8';
const HLS_PRELOAD = `<link rel="preload" href="${HLS_LINK}" as="fetch">`;

test('the preloaded HLS playlist is offered after the MP4 streams, as a direct link', async () => {
  const provider = create();
  const html = pageWith({ head: HLS_PRELOAD, body: `<video src="${TAG_LINK}"></video>` });
  const meta = provider.parseVideoPage({ id: TAG_ID, html });
  assert.equal(meta.extra.hlsUrl, HLS_LINK);
  assert.deepEqual(await provider.getStreams(meta), {
    streams: [
      { type: 'movie', url: TAG_LINK, name: '480p' },
      { type: 'movie', url: HLS_LINK, name: 'HLS (auto)' },
    ],
  });
});

test('the HLS playlist comes after the download links too', async () => {
  const provider = create();
  const initials = { downloadDropdownComponent: { sources: { mp4: { '720p': 'https://cdn.example.com/720.mp4' } } } };
  const meta = provider.parseVideoPage({ id: TAG_ID, html: pageWith({ head: HLS_PRELOAD, initials }) });
  const { streams } = await provider.getStreams(meta);
  assert.deepEqual(streams.map((s) => s.name), ['720p', 'HLS (auto)']);
});

test('a page with an HLS playlist but no MP4 offers just the playlist', async () => {
  const provider = create();
  const meta = provider.parseVideoPage({ id: TAG_ID, html: pageWith({ head: HLS_PRELOAD }) });
  assert.deepEqual(meta.extra.mp4Sources, []);
  assert.deepEqual(await provider.getStreams(meta), { streams: [{ type: 'movie', url: HLS_LINK, name: 'HLS (auto)' }] });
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
  const meta = provider.parseVideoPage({ id: TAG_ID, html: pageWith({ head }) });
  assert.equal(meta.extra.hlsUrl, undefined);
});

test('a page with nothing playable logs what it does contain, as counts only', async () => {
  const provider = create();
  const body = '<video><source type="video/mp4"></video><video src="https://cdn.example.com/a.mp4"></video>';
  const head = '<link rel="preload" href="https://cdn.example.com/a.m3u8">';
  const meta = provider.parseVideoPage({ id: TAG_ID, html: pageWith({ head, body }) });
  assert.deepEqual(meta.extra.pageHints, { videoTags: 2, sourceTags: 1, playlistLinks: 1 });

  const original = console.warn;
  const warnings = [];
  console.warn = (line) => warnings.push(line);
  try {
    assert.deepEqual(await provider.getStreams(meta), { streams: [] });
  } finally {
    console.warn = original;
  }
  assert.deepEqual(JSON.parse(warnings[0]).pageHints, { videoTags: 2, sourceTags: 1, playlistLinks: 1 });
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
