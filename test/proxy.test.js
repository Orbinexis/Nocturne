'use strict';

// Stream proxy: link signing, the HTTP route (ranges, refusals, allow-lists, expired links), header
// injection per provider profile, log hygiene, and the wiring that gives Porntrex and XHamster proxy
// links on the address the client used. Upstream sites are stubbed; requests to 127.0.0.1 use the real
// fetch. This proves the addon's behaviour; it does NOT prove the real CDNs accept the requests, which
// is checked live with scripts/xhamster-diagnose.js and scripts/playback-check.js.

const { test, before, after } = require('node:test');
const assert = require('node:assert').strict;
const fs = require('node:fs');
const path = require('node:path');

const serveHTTP = require('../server-sdk');
const addonInterface = require('../addon');
const { verify, proxyUrl, proxyStreamUrls } = require('../lib/proxy');

const TOKEN = 'p4Rz9Kq2Xv7Lm1Tn6Wb3Yc8Hd5Fg0JsA'; // test value only
const MEDIA = Buffer.from('0123456789ABCDEFGHIJ'); // 20 bytes standing in for a video file
const XH_REFERER = 'https://xhamster.com/';

const fixture = (...parts) => fs.readFileSync(path.join(__dirname, 'fixtures', ...parts), 'utf8');
const realFetch = global.fetch;
const external = []; // every request the stubbed network received: { url, range, referer, cookie }

function media(range) {
  const common = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes' };
  const match = /^bytes=(\d+)-(\d+)$/.exec(range || '');
  if (match) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    return new Response(MEDIA.subarray(start, end + 1), {
      status: 206,
      headers: { ...common, 'content-range': `bytes ${start}-${end}/${MEDIA.length}` },
    });
  }
  return new Response(MEDIA, { status: 200, headers: common });
}

async function stubbedFetch(url, options) {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1')) return realFetch(url, options);
  const headers = (options && options.headers) || {};
  // Header names are case-insensitive: the proxy sends "Referer" (profile) and "range" (forwarded).
  const pick = (name) => {
    const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
    return found ? found[1] : undefined;
  };
  external.push({ url: u, range: pick('range'), referer: pick('referer'), cookie: pick('cookie') });
  const host = new URL(u).hostname;

  if (u.startsWith('https://www.porntrex.com/video/')) return new Response(fixture('porntrex', 'video.html'), { status: 200 });
  if (u.startsWith(TAG_ONLY_ID)) return new Response(TAG_ONLY_PAGE, { status: 200 });
  if (u.startsWith('https://xhamster.com/videos/')) return new Response(fixture('xhamster', 'video-b.html'), { status: 200 });

  if (host === 'www.porntrex.com' && u.includes('/get_file/refused')) return new Response('forbidden', { status: 403 });
  if (host === 'www.porntrex.com' && u.includes('/get_file/')) return media(pick('range'));

  if (host.endsWith('xhmediacdn.com')) {
    if (u.includes('/refused/')) return new Response('forbidden', { status: 403 });
    if (u.includes('end=1,')) return new Response('forbidden', { status: 403 }); // an expired link
    // The real CDN rule, as far as the diagnostics show: no Referer from the site, no file.
    if (pick('referer') !== XH_REFERER) return new Response('forbidden', { status: 403 });
    return media(pick('range'));
  }
  return new Response('not stubbed', { status: 404 });
}

const PORNTREX_ID = 'https://www.porntrex.com/video/1888347/fixture';
const XHAMSTER_ID = 'https://xhamster.com/videos/fixture-xhAbCdE';
// A video without download links: only its <video> tag carries a plain MP4 (link scrubbed: test key,
// documentation IP).
const TAG_ONLY_ID = 'https://xhamster.com/videos/tag-only-xhTagOnl';
const TAG_ONLY_HLS = 'https://video-am.xhmediacdn.com/key=TESTKEY/data=203.0.113.7/000/000/master.m3u8';
const TAG_ONLY_PAGE = `<html><head><link rel="preload" href="${TAG_ONLY_HLS}" as="fetch"></head><body>`
  + '<video src="https://video5.xhmediacdn.com/key=TESTKEY,end=1893456000,limit=3/'
  + 'data=203.0.113.7-dvp/referer=force,.xhcdn.com,.xhamster.com/speed=0/000/000/000/480p.h264.mp4"></video>'
  + '<script>window.initials={"videoModel":{"title":"Tag only"}};</script></body></html>';
const enc = encodeURIComponent;

let server;
let base;
let tokenServer;
let tokenBase;

before(async () => {
  global.fetch = stubbedFetch;
  server = (await serveHTTP(addonInterface, { port: 0, host: '127.0.0.1' })).server;
  base = `http://127.0.0.1:${server.address().port}`;
  tokenServer = (await serveHTTP(addonInterface, { port: 0, host: '127.0.0.1', accessToken: TOKEN })).server;
  tokenBase = `http://127.0.0.1:${tokenServer.address().port}`;
});

after(async () => {
  global.fetch = realFetch;
  for (const s of [server, tokenServer]) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
});

async function streamUrls(from, id, prefix = '') {
  const res = await realFetch(`${from}${prefix}/stream/movie/${enc(id)}.json`);
  assert.equal(res.status, 200);
  return (await res.json()).streams.map((s) => s.url);
}

// Runs fn while capturing everything logged through console.info/warn/error.
async function capturingLogs(fn) {
  const saved = { info: console.info, warn: console.warn, error: console.error };
  const lines = [];
  const grab = (...parts) => lines.push(parts.join(' '));
  console.info = grab;
  console.warn = grab;
  console.error = grab;
  try {
    return { result: await fn(), lines };
  } finally {
    console.info = saved.info;
    console.warn = saved.warn;
    console.error = saved.error;
  }
}

const CDN = (extra) => `https://video5.xhmediacdn.com/key=SECRETKEY,end=${extra.end},limit=3/data=9.9.9.9-dvp/referer=force,.xhcdn.com,.xhamster.com/${extra.tail}`;
const FAR_FUTURE = 9999999999;

test('a signed link verifies for its own payload only and carries the provider name', () => {
  const link = proxyUrl('http://h:1', 'https://www.porntrex.com/get_file/1/abc/video.mp4/', 'porntrex');
  const [, signature, encoded] = /\/proxy\/([\w-]+)\/([\w-]+)$/.exec(link);
  assert.deepEqual(verify(signature, encoded), { url: 'https://www.porntrex.com/get_file/1/abc/video.mp4/', provider: 'porntrex' });
  assert.equal(verify(signature.slice(1) + 'x', encoded), null, 'tampered signature');
  const other = Buffer.from(JSON.stringify({ u: 'https://evil.example/x', p: 'porntrex' })).toString('base64url');
  assert.equal(verify(signature, other), null, 'signature reused for another payload');
  assert.equal(verify('', ''), null);
  assert.equal(verify('nonsense', '%%%'), null);
});

test('proxyStreamUrls leaves HLS playlists alone, since their segment links are relative to the playlist', () => {
  const response = {
    streams: [
      { url: 'https://cdn.example.com/a/master.m3u8' },
      { url: 'https://cdn.example.com/a/index.m3u8?token=1' },
      { url: 'https://cdn.example.com/a/video.mp4' },
    ],
  };
  const out = proxyStreamUrls(response, 'http://127.0.0.1:1', 'xhamster');
  assert.equal(out.streams[0].url, 'https://cdn.example.com/a/master.m3u8');
  assert.equal(out.streams[1].url, 'https://cdn.example.com/a/index.m3u8?token=1');
  assert.ok(out.streams[2].url.startsWith('http://127.0.0.1:1/proxy/'), out.streams[2].url);
});

test('proxyStreamUrls rewrites https streams only, records the provider, and does nothing without an origin', () => {
  const response = { streams: [{ url: 'https://a.example/v.mp4', name: '720p' }, { url: 'http://b.example/v.mp4' }, { name: 'no url' }] };
  const rewritten = proxyStreamUrls(response, 'http://addon:49581', 'xhamster');
  assert.match(rewritten.streams[0].url, /^http:\/\/addon:49581\/proxy\//);
  const [, signature, encoded] = /\/proxy\/([\w-]+)\/([\w-]+)$/.exec(rewritten.streams[0].url);
  assert.equal(verify(signature, encoded).provider, 'xhamster');
  assert.equal(rewritten.streams[0].name, '720p');
  assert.equal(rewritten.streams[1].url, 'http://b.example/v.mp4');
  assert.deepEqual(rewritten.streams[2], { name: 'no url' });
  assert.equal(proxyStreamUrls(response, undefined, 'xhamster'), response);
});

test('Porntrex and XHamster streams come back as proxy links on the address the client used', async () => {
  for (const id of [PORNTREX_ID, XHAMSTER_ID]) {
    const urls = await streamUrls(base, id);
    assert.ok(urls.length > 0, `no streams for ${id}`);
    // HLS playlists are the one exception: they are handed out directly, because their segment links are
    // relative to the playlist (see proxyStreamUrls in lib/proxy.js). The saved XHamster page preloads one.
    const isPlaylist = (url) => /\.m3u8(?:$|[?/#])/i.test(url);
    const files = urls.filter((url) => !isPlaylist(url));
    assert.ok(files.length > 0, `no video files for ${id}`);
    for (const url of files) assert.ok(url.startsWith(`${base}/proxy/`), url);
    const playlists = urls.filter(isPlaylist);
    assert.equal(playlists.length, id === XHAMSTER_ID ? 1 : 0, `playlists for ${id}`);
    for (const url of playlists) assert.match(url, /^https:\/\/[\w.-]+\.xhmediacdn\.com\//, url);
  }
});

test('only Porntrex and XHamster declare a stream proxy profile, and the profiles are what was diagnosed', () => {
  const { getProviderByName } = require('../provider');
  for (const name of ['eporner', 'xvideos', 'spankbang', 'sxyprn']) {
    assert.equal(getProviderByName(name).streamProxy, null, `${name} should hand out direct links`);
  }
  assert.deepEqual(getProviderByName('porntrex').streamProxy, { hosts: ['porntrex.com'], headers: {} });
  assert.deepEqual(getProviderByName('xhamster').streamProxy, {
    hosts: ['xhmediacdn.com', 'xhcdn.com'],
    headers: { Referer: XH_REFERER },
  });
});

test('PROXY_STREAMS=false hands out the direct links', async () => {
  process.env.PROXY_STREAMS = 'false';
  try {
    for (const id of [PORNTREX_ID, XHAMSTER_ID]) {
      const urls = await streamUrls(base, id);
      assert.ok(urls.length > 0);
      for (const url of urls) assert.match(url, /^https:\/\//);
    }
  } finally {
    delete process.env.PROXY_STREAMS;
  }
});

test('the XHamster proxy adds the site Referer, forwards Range, and sends no cookies', async () => {
  const [url] = await streamUrls(base, XHAMSTER_ID);

  const part = await realFetch(url, { headers: { Range: 'bytes=2-6', Cookie: 'session=SHOULD-NOT-LEAK', Referer: 'https://client.example/' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-6/20');
  assert.equal(Buffer.from(await part.arrayBuffer()).toString(), '23456');

  const upstream = external.filter((c) => c.url.includes('xhmediacdn.com')).pop();
  assert.equal(upstream.referer, XH_REFERER, 'the site Referer was not sent to the CDN');
  assert.equal(upstream.range, 'bytes=2-6', 'Range was not forwarded');
  assert.equal(upstream.cookie, undefined, 'a cookie from the player reached the CDN');
});

test('a video without download links plays its video-tag MP4 through the proxy, and offers its HLS playlist directly', async () => {
  const urls = await streamUrls(base, TAG_ONLY_ID);
  assert.equal(urls.length, 2);
  assert.ok(urls[0].startsWith(`${base}/proxy/`), urls[0]);
  assert.equal(urls[1], TAG_ONLY_HLS, 'the playlist must not be rewritten to a proxy link');

  const part = await realFetch(urls[0], { headers: { Range: 'bytes=0-3' } });
  assert.equal(part.status, 206);
  assert.equal(Buffer.from(await part.arrayBuffer()).toString(), '0123');
  const upstream = external.filter((c) => c.url.includes('xhmediacdn.com')).pop();
  assert.equal(upstream.referer, XH_REFERER, 'the site Referer was not sent to the CDN');
  assert.equal(upstream.cookie, undefined);
});

test('the Porntrex proxy sends no Referer at all', async () => {
  const [url] = await streamUrls(base, PORNTREX_ID);
  const full = await realFetch(url);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(Buffer.from(await full.arrayBuffer()).toString(), MEDIA.toString());
  const upstream = external.filter((c) => c.url.includes('/get_file/')).pop();
  assert.equal(upstream.referer, undefined);

  const head = await realFetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test('getStreams logs the extraction stage without any signature, IP or URL', async () => {
  const { lines } = await capturingLogs(() => streamUrls(base, XHAMSTER_ID));
  const stage = lines.find((l) => l.includes('"stage":"extract"'));
  assert.ok(stage, 'no extraction-stage log line');
  assert.ok(/"qualities":\[/.test(stage) && /"rules":\{/.test(stage));
  for (const line of lines) assert.ok(!/key=|data=|\.mp4/.test(line), `credential-looking text in a log line: ${line}`);
});

test('an expired link is answered 410, with a stage log that holds no secret', async () => {
  const link = proxyUrl(base, CDN({ end: 1, tail: 'a.mp4' }), 'xhamster');
  const { result, lines } = await capturingLogs(async () => {
    const res = await realFetch(link);
    await res.arrayBuffer();
    return res.status;
  });
  assert.equal(result, 410);
  const entry = lines.find((l) => l.includes('proxy.link-expired'));
  assert.ok(entry, lines.join('\n'));
  assert.ok(entry.includes('"expired":true') && entry.includes('"refererSent":true'));
  for (const line of lines) assert.ok(!/SECRETKEY|9\.9\.9\.9/.test(line), `secret in a log line: ${line}`);
});

test('another refusal keeps its status and logs the link rules, again without secrets', async () => {
  const link = proxyUrl(base, CDN({ end: FAR_FUTURE, tail: 'refused/a.mp4' }), 'xhamster');
  const { result, lines } = await capturingLogs(async () => {
    const res = await realFetch(link);
    await res.arrayBuffer();
    return res.status;
  });
  assert.equal(result, 403);
  const entry = lines.find((l) => l.includes('proxy.upstream-refused'));
  assert.ok(entry, lines.join('\n'));
  assert.ok(entry.includes('"concurrentLimit":3') && entry.includes('"ipBound":true') && entry.includes('"refererRule":true'));
  for (const line of lines) assert.ok(!/SECRETKEY|9\.9\.9\.9/.test(line), `secret in a log line: ${line}`);

  const porntrex = await realFetch(proxyUrl(base, 'https://www.porntrex.com/get_file/refused/video.mp4/', 'porntrex'));
  assert.equal(porntrex.status, 403);
  assert.equal((await porntrex.arrayBuffer()).byteLength, 0);
});

test('bad signatures, wrong provider or host, other schemes and unknown providers are 404 and reach no site', async () => {
  const callsBefore = external.length;
  const good = 'https://www.porntrex.com/get_file/1/abc/video.mp4/';
  const goodLink = proxyUrl(base, good, 'porntrex');
  const refused = [
    goodLink.replace(/\/proxy\/[\w-]+\//, `/proxy/${'A'.repeat(43)}/`), // bad signature
    proxyUrl(base, 'https://evil.example/x.mp4', 'porntrex'), // host not in the Porntrex profile
    proxyUrl(base, 'https://evil.example/x.mp4', 'xhamster'), // host not in the XHamster profile
    proxyUrl(base, good, 'xhamster'), // Porntrex host under the XHamster profile
    proxyUrl(base, CDN({ end: FAR_FUTURE, tail: 'a.mp4' }), 'porntrex'), // XHamster CDN under the Porntrex profile
    proxyUrl(base, 'http://www.porntrex.com/get_file/1/abc/video.mp4/', 'porntrex'), // plain http
    proxyUrl(base, good, 'eporner'), // a provider without a profile
    proxyUrl(base, good, 'no-such-provider'),
  ];
  const { lines } = await capturingLogs(async () => {
    for (const url of refused) {
      const res = await realFetch(url);
      assert.equal(res.status, 404, url.slice(0, 80));
      await res.arrayBuffer();
    }
  });
  assert.equal(external.length, callsBefore, 'a refused link still triggered an outgoing request');
  assert.equal(lines.filter((l) => l.includes('proxy.reject')).length, refused.length);
});

test('with ACCESS_TOKEN the proxy links carry the token and work only with it', async () => {
  const urls = await streamUrls(tokenBase, PORNTREX_ID, `/${TOKEN}`);
  assert.ok(urls.length > 0);
  for (const url of urls) assert.ok(url.startsWith(`${tokenBase}/${TOKEN}/proxy/`), url);

  const ok = await realFetch(urls[0]);
  assert.equal(ok.status, 200);
  await ok.arrayBuffer();

  const withoutToken = await realFetch(urls[0].replace(`/${TOKEN}/`, '/'));
  assert.equal(withoutToken.status, 404);
  await withoutToken.arrayBuffer();
});
