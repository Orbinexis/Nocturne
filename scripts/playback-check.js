#!/usr/bin/env node
/*
 * Stream lifecycle check through a RUNNING addon (start it with yarn start): catalog -> meta -> stream
 * response -> the requests a player makes against the returned URLs.
 *
 *   node playback-check.js                 xhamster (an HLS playlist) and porntrex (through the proxy)
 *   node playback-check.js xhamster        one provider
 *   node playback-check.js --base=http://192.168.1.20:49581/<token>   another address (include any token)
 *
 * For a stream served through the proxy it sends the requests a player sends (HEAD, a tiny Range, an
 * open-ended Range read for 256 KB, a range at the end of the file, four parallel ranges) and reports what
 * came back. For an HLS playlist (handed out directly, never proxied) it reads the master playlist, the best
 * variant and asks for a few bytes of the first segments. That shows the addon delivers something playable.
 * It does NOT show that a player plays it: confirm that by hand in Stremio Desktop, Nuvio on Windows and
 * Nuvio on iPhone. Nothing secret is printed or saved (links are shown redacted).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const mediaLink = (() => {
  try {
    return require(path.join(ROOT, 'lib', 'media-link'));
  } catch (e) {
    return { redactUrl: (u) => String(u).split(/[?#]/)[0].slice(0, 80) + '...' };
  }
})();

const args = process.argv.slice(2);
const baseArg = args.find((a) => a.startsWith('--base='));
const base = (baseArg ? baseArg.slice('--base='.length) : 'http://127.0.0.1:49581').replace(/\/$/, '');
const wanted = args.filter((a) => !a.startsWith('--'));
const providers = wanted.length ? wanted : ['xhamster', 'porntrex'];
const maxArg = args.find((a) => a.startsWith('--max='));
// An XHamster video whose page has no preloaded playlist has no streams, so look through several entries.
const MAX_ENTRIES = maxArg ? Number(maxArg.slice('--max='.length)) || 40 : 40;

const DELAY_MS = process.env.PLAYBACK_CHECK_DELAY_MS ? Number(process.env.PLAYBACK_CHECK_DELAY_MS) : 1500;
const TIMEOUT_MS = 60000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const enc = encodeURIComponent;
const errText = (e) => `${e.name}: ${e.message}` + (e.cause && e.cause.code ? ` (${e.cause.code})` : '');

async function getJson(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch (e) {
    return { error: errText(e) };
  }
}

async function request(url, method, headers, readBytes) {
  try {
    const res = await fetch(url, { method, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    let bytesRead = 0;
    if (res.body) {
      const reader = res.body.getReader();
      while (bytesRead < readBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        bytesRead += value.length;
      }
      await reader.cancel().catch(() => {});
    }
    return { status: res.status, contentType: res.headers.get('content-type'), contentRange: res.headers.get('content-range'), contentLength: res.headers.get('content-length'), bytesRead };
  } catch (e) {
    return { error: errText(e) };
  }
}

const ok = (r) => r && (r.status === 200 || r.status === 206) && !r.error;

const isPlaylistUrl = (url) => {
  try {
    return /\.m3u8(?:\/|$)/i.test(new URL(url).pathname);
  } catch (e) {
    return false;
  }
};

async function getText(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = res.ok ? await res.text() : '';
    return { status: res.status, text: text.length <= 2000000 ? text : '' };
  } catch (e) {
    return { error: errText(e) };
  }
}

// An HLS playlist is handed out directly (it never goes through the proxy). What a player does with it:
// master playlist -> a variant playlist -> its segments. Checked here: the master, the best variant, and a
// tiny range of each of the first three segments.
async function checkPlaylist(url) {
  const out = {};
  const master = await getText(url);
  out.master = { status: master.status || null, error: master.error || null };
  if (!master.text || !master.text.startsWith('#EXTM3U')) {
    out.problem = 'master playlist unreadable';
    return out;
  }
  const lines = master.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const next = lines[i + 1];
    if (!next || next.startsWith('#')) continue;
    const size = /RESOLUTION=\d+x(\d+)/.exec(lines[i]);
    const bandwidth = /(?:^|[:,])BANDWIDTH=(\d+)/.exec(lines[i]);
    variants.push({ height: size ? Number(size[1]) : null, bandwidth: bandwidth ? Number(bandwidth[1]) : 0, uri: next });
  }
  out.variants = variants.map((v) => (v.height ? `${v.height}p` : '?'));
  if (!variants.length) {
    out.problem = 'no variants in the master playlist';
    return out;
  }
  const best = [...variants].sort((a, b) => b.bandwidth - a.bandwidth)[0];
  const variantUrl = new URL(best.uri, url).href;
  const variant = await getText(variantUrl);
  out.variant = { quality: best.height ? `${best.height}p` : '?', status: variant.status || null, error: variant.error || null };
  if (!variant.text || !variant.text.startsWith('#EXTM3U')) {
    out.problem = 'variant playlist unreadable';
    return out;
  }
  const vlines = variant.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const segments = vlines.filter((l) => !l.startsWith('#'));
  out.segments = segments.length;
  out.seconds = Math.round(vlines.filter((l) => l.startsWith('#EXTINF:')).reduce((sum, l) => sum + (parseFloat(l.slice(8)) || 0), 0));
  out.encryption = [...new Set(vlines.filter((l) => /^#EXT-X-KEY:/.test(l)).map((l) => (/METHOD=([^,]+)/.exec(l) || [])[1] || '?'))];
  if (!segments.length) {
    out.problem = 'no segments in the variant playlist';
    return out;
  }
  const first = segments.slice(0, 3).map((s) => new URL(s, variantUrl).href);
  out.firstSegments = await Promise.all(first.map((u) => request(u, 'GET', { Range: 'bytes=0-1' }, 2)));
  return out;
}

async function check(provider, catalogs) {
  const r = { provider, steps: {} };
  const catalog = catalogs.find((c) => c.id.split('.')[0] === provider);
  if (!catalog) {
    r.verdict = 'NO CATALOG FOR THIS PROVIDER';
    return r;
  }

  // 1. catalog discovery
  const page = await getJson(`${base}/catalog/movie/${enc(catalog.id)}.json`);
  const metas = (page.body && page.body.metas) || [];
  r.steps.catalog = { status: page.status || null, error: page.error || null, entries: metas.length };
  if (!metas.length) {
    r.verdict = 'CATALOG EMPTY';
    return r;
  }

  // 2-3. stream response for the first entry that has streams (one request per entry), then its meta
  let chosen = null;
  const tried = [];
  for (const entry of metas.slice(0, MAX_ENTRIES)) {
    await sleep(DELAY_MS);
    const stream = await getJson(`${base}/stream/movie/${enc(entry.id)}.json`);
    const streams = (stream.body && stream.body.streams) || [];
    tried.push({ id: mediaLink.redactUrl(entry.id), streams: streams.length });
    if (streams.length) {
      chosen = { entry, streams };
      break;
    }
  }
  r.steps.extraction = { tried: tried.length, withStreams: chosen ? 1 : 0 };
  if (chosen) {
    const meta = await getJson(`${base}/meta/movie/${enc(chosen.entry.id)}.json`);
    r.steps.meta = { status: meta.status || null, name: !!(meta.body && meta.body.meta && meta.body.meta.name) };
  }
  if (!chosen) {
    r.verdict = `NO STREAMS IN THE FIRST ${tried.length} ENTRIES (try --max=80)`;
    return r;
  }
  const top = chosen.streams[0];
  const proxied = /\/proxy\/[\w-]+\/[\w-]+$/.test(top.url);
  r.steps.streamResponse = { qualities: chosen.streams.map((s) => s.name), firstUrl: mediaLink.redactUrl(top.url), proxied };

  // 4a. an HLS playlist: master -> variant -> segments
  if (isPlaylistUrl(top.url)) {
    await sleep(DELAY_MS);
    r.steps.playlist = await checkPlaylist(top.url);
    const p = r.steps.playlist;
    const segmentsOk = Boolean(p.firstSegments) && p.firstSegments.every(ok);
    r.verdict = !p.problem && segmentsOk
      ? 'ADDON HANDS OUT A WORKING HLS PLAYLIST (playlists and segments answer; confirm playback by hand in each player)'
      : `HLS PLAYLIST PROBLEM: ${p.problem || 'a segment request failed'}`;
    return r;
  }

  // 4b. a file: the requests a player makes
  const probes = {};
  await sleep(DELAY_MS);
  probes.head = await request(top.url, 'HEAD', {}, 0);
  probes.tinyRange = await request(top.url, 'GET', { Range: 'bytes=0-1' }, 0);
  probes.openEnded = await request(top.url, 'GET', { Range: 'bytes=0-' }, 262144);
  const total = Number((/\/(\d+)$/.exec(probes.tinyRange.contentRange || '') || [])[1]) || 0;
  probes.tail = total > 70000 ? await request(top.url, 'GET', { Range: `bytes=${total - 65536}-` }, 65536) : { skipped: 'file size unknown or too small' };
  probes.parallel = await Promise.all(['bytes=0-1', 'bytes=1000-1001', 'bytes=2000-2001', 'bytes=3000-3001'].map((range) => request(top.url, 'GET', { Range: range }, 0)));
  r.steps.playerRequests = {
    head: probes.head,
    tinyRange: probes.tinyRange,
    openEnded: probes.openEnded,
    tail: probes.tail,
    parallelStatuses: probes.parallel.map((p) => p.status || p.error),
  };

  const failures = [];
  if (!ok(probes.head)) failures.push('HEAD');
  if (!ok(probes.tinyRange) || probes.tinyRange.status !== 206) failures.push('tiny Range (expected 206)');
  if (!ok(probes.openEnded) || probes.openEnded.bytesRead === 0) failures.push('open-ended Range');
  if (probes.tail.status !== undefined && !ok(probes.tail)) failures.push('tail Range');
  if (!probes.parallel.every(ok)) failures.push('parallel Ranges');
  r.verdict = failures.length
    ? `PLAYER-STYLE REQUESTS FAILED: ${failures.join(', ')}`
    : proxied
      ? 'ADDON AND PROXY DELIVER THE FILE (confirm playback by hand in each player)'
      : 'DIRECT LINK ANSWERS (not proxied; players must reach the site themselves)';
  return r;
}

(async () => {
  const manifest = await getJson(`${base}/manifest.json`);
  if (!manifest.body || !manifest.body.catalogs) {
    console.error(`Could not read ${base}/manifest.json (${manifest.error || 'HTTP ' + manifest.status}). Is the addon running (yarn start)?`);
    process.exit(1);
  }
  const results = [];
  for (const provider of providers) {
    console.log(`checking ${provider} ...`);
    results.push(await check(provider, manifest.body.catalogs));
    await sleep(DELAY_MS);
  }

  const dir = path.join(__dirname, 'output');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `playback-check-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify({ base: base.replace(/\/[\w-]{24,}$/, '/<token>'), when: new Date().toISOString(), results }, null, 2), 'utf8');

  for (const r of results) {
    console.log(`\n${r.provider}: ${r.verdict}`);
    if (r.steps.catalog) console.log(`  catalog entries: ${r.steps.catalog.entries}`);
    if (r.steps.extraction) console.log(`  entries tried for streams: ${r.steps.extraction.tried}`);
    if (r.steps.streamResponse) console.log(`  streams: ${r.steps.streamResponse.qualities.join(', ')}   proxied: ${r.steps.streamResponse.proxied}`);
    if (r.steps.playlist) {
      const p = r.steps.playlist;
      console.log(`  HLS master ${p.master.status || p.master.error}; variants ${(p.variants || []).join(', ') || 'none read'}`);
      if (p.variant) {
        console.log(`  best variant ${p.variant.quality} ${p.variant.status || p.variant.error}; ${p.segments === undefined ? '?' : p.segments} segments, ${p.seconds === undefined ? '?' : p.seconds} s; encryption: ${(p.encryption || []).join(', ') || 'none'}`);
      }
      if (p.firstSegments) console.log(`  first segments (tiny range): ${p.firstSegments.map((s) => s.status || s.error).join(', ')}`);
    }
    if (r.steps.playerRequests) {
      const p = r.steps.playerRequests;
      console.log(`  HEAD ${p.head.status || p.head.error} | tiny range ${p.tinyRange.status || p.tinyRange.error} | open-ended ${p.openEnded.status || p.openEnded.error} (${p.openEnded.bytesRead} B) | tail ${p.tail.status || p.tail.skipped || p.tail.error} | parallel ${p.parallelStatuses.join(',')}`);
    }
  }
  console.log('\nReport written to:\n  ' + file);
})();
