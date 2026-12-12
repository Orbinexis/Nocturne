'use strict';

// End-to-end HTTP tests: the real Express server on an ephemeral port, the real SDK router and
// handlers, and saved pages instead of the network. Requests to 127.0.0.1 use the real fetch;
// everything else is answered by stubbedFetch (a fixture, a failure mode, or a 404) and recorded
// in externalCalls.

const { test, before, after } = require('node:test');
const assert = require('node:assert').strict;
const fs = require('node:fs');
const path = require('node:path');

const packageInfo = require('../package.json');
const serveHTTP = require('../server-sdk');
const addonInterface = require('../addon');

const fixture = (...parts) => fs.readFileSync(path.join(__dirname, 'fixtures', ...parts), 'utf8');

const realFetch = global.fetch;
const externalCalls = [];
let failureMode = null; // null | 'http500' | 'garbage' | 'challenge' | 'timeout'

const page = (body) => ({ ok: true, status: 200, text: async () => body });

async function stubbedFetch(url, options) {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1')) {
    return realFetch(url, options);
  }
  externalCalls.push(u);
  switch (failureMode) {
    case 'http500':
      return { ok: false, status: 500, text: async () => 'Internal Server Error' };
    case 'garbage':
      return page('<html><body><p>unexpected</p>');
    case 'challenge':
      return { ok: false, status: 403, text: async () => fixture('blocked', 'spankbang-challenge.html') };
    case 'timeout': {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    }
    default:
      break;
  }
  if (u.startsWith('https://xhamster.com/newest')) return page(fixture('xhamster', 'listing.html'));
  if (u.startsWith('https://xhamster.com/videos/')) return page(fixture('xhamster', 'video-b.html'));
  return { ok: false, status: 404, text: async () => `not stubbed: ${u}` };
}

let server;
let base;
const get = (p) => realFetch(base + p);

before(async () => {
  global.fetch = stubbedFetch;
  const started = await serveHTTP(addonInterface, { port: 0, host: '127.0.0.1' });
  server = started.server;
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  global.fetch = realFetch;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test('GET /health reports ok and the package version', async () => {
  const res = await get('/health');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.version, packageInfo.version);
  assert.equal(typeof body.uptimeSeconds, 'number');
});

test('GET /manifest.json serves the manifest as JSON with CORS enabled', async () => {
  const res = await get('/manifest.json');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const manifest = await res.json();
  assert.equal(manifest.id, addonInterface.manifest.id);
  assert.equal(manifest.catalogs.length, addonInterface.manifest.catalogs.length);
});

test('GET / serves the landing page', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
});

test('catalog request returns entries (catalog id contains "+")', async () => {
  const res = await get(`/catalog/movie/${encodeURIComponent('xhamster.hd+')}.json`);
  assert.equal(res.status, 200);
  const { metas } = await res.json();
  assert.ok(metas.length > 0, 'no entries');
  for (const m of metas) {
    assert.match(m.id, /^https:\/\/xhamster\.com\/(videos|shorts)\//);
  }
});

test('meta request with a URL id works end to end', async () => {
  const id = 'https://xhamster.com/videos/fixture-xhAbCdE';
  const res = await get(`/meta/movie/${encodeURIComponent(id)}.json`);
  assert.equal(res.status, 200);
  const { meta } = await res.json();
  assert.ok(meta.name, 'meta without a name');
  assert.equal(meta.id, id);
});

test('stream request with a URL id returns https stream URLs', async () => {
  const id = 'https://xhamster.com/videos/fixture-xhAbCdE';
  const res = await get(`/stream/movie/${encodeURIComponent(id)}.json`);
  assert.equal(res.status, 200);
  const { streams } = await res.json();
  assert.ok(streams.length > 0, 'no streams');
  const playlists = streams.filter((s) => /\.m3u8(?:$|[?/#])/i.test(s.url));
  // The saved page preloads one HLS playlist; it is handed out directly, because its segment links are
  // relative to the playlist and a proxy link could not serve them (see lib/proxy.js).
  assert.equal(playlists.length, 1, 'expected the page\'s HLS playlist');
  assert.match(playlists[0].url, /^https:\/\//);
  for (const s of streams.filter((x) => !playlists.includes(x))) {
    // The MP4 links go through the addon's stream proxy (lib/proxy.js), so they are on the addon's own address.
    assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/proxy\//);
  }
});

test('ids that no provider claims get an empty answer and cause no outgoing request', async () => {
  const callsBefore = externalCalls.length;
  const ids = ['tt0111161', 'https://evil.example/?next=xhamster', 'http://169.254.169.254/latest/xhamster'];
  for (const id of ids) {
    const res = await get(`/stream/movie/${encodeURIComponent(id)}.json`);
    const body = await res.json();
    assert.deepEqual(body.streams, [], id);
  }
  assert.equal(externalCalls.length, callsBefore, 'an unclaimed id triggered an outgoing request');
});

// Failure matrix: every registered provider x every way a site can fail. Whatever the site does,
// the client must get HTTP 200 with a valid, empty answer, never a 5xx or a malformed body.
const sampleIds = {
  eporner: 'https://www.eporner.com/video-fixture/some-title/',
  xhamster: 'https://xhamster.com/videos/fixture-xhAbCdE',
  xvideos: 'https://www.xvideos.com/video.fixture/some_title',
  porntrex: 'https://www.porntrex.com/video/1/fixture',
  spankbang: 'https://spankbang.com/abc/video/fixture',
  sxyprn: 'https://www.sxyprn.com/post/abc.html',
};

for (const mode of ['http500', 'garbage', 'challenge', 'timeout']) {
  for (const [name, id] of Object.entries(sampleIds)) {
    test(`${name}: site failure "${mode}" gives valid empty meta and stream answers`, async () => {
      failureMode = mode;
      try {
        const metaRes = await get(`/meta/movie/${encodeURIComponent(id)}.json`);
        assert.equal(metaRes.status, 200);
        const metaBody = await metaRes.json();
        assert.equal(typeof metaBody.meta, 'object');
        assert.ok(metaBody.meta !== null);
        assert.ok(
          Object.keys(metaBody.meta).length === 0 || metaBody.meta.name,
          'a failed page produced a half-empty meta without a name'
        );

        const streamRes = await get(`/stream/movie/${encodeURIComponent(id)}.json`);
        assert.equal(streamRes.status, 200);
        const streamBody = await streamRes.json();
        assert.ok(Array.isArray(streamBody.streams));
        assert.deepEqual(streamBody.streams, [], 'streams were returned for a failed page');
      } finally {
        failureMode = null;
      }
    });
  }
}

test('catalog requests survive every site failure mode', async () => {
  for (const mode of ['http500', 'garbage', 'challenge', 'timeout']) {
    failureMode = mode;
    try {
      for (const c of addonInterface.manifest.catalogs) {
        const res = await get(`/catalog/movie/${encodeURIComponent(c.id)}.json`);
        assert.equal(res.status, 200, `${c.id} / ${mode}`);
        const body = await res.json();
        assert.deepEqual(body.metas, [], `${c.id} / ${mode}`);
      }
    } finally {
      failureMode = null;
    }
  }
});

test('invalid requests never produce a server error', async () => {
  const paths = [
    '/meta/series/anything.json',
    '/nonsense/movie/x.json',
    '/catalog/movie/unknown-catalog.json',
    '/stream/movie/.json',
    '/meta/movie/%E0%A4%A.json',
  ];
  for (const p of paths) {
    const res = await get(p);
    assert.ok(res.status < 500, `${p} -> ${res.status}`);
    await res.arrayBuffer();
  }
});
