#!/usr/bin/env node
/*
 * Stream lifecycle check through a RUNNING addon (start it with yarn start): catalog -> meta -> stream
 * response -> the requests a player makes against the returned URLs.
 *
 *   node playback-check.js                 xhamster and porntrex (the providers served through the proxy)
 *   node playback-check.js xhamster        one provider
 *   node playback-check.js --base=http://192.168.1.20:49581/<token>   another address (include any token)
 *
 * It sends the requests a player sends (HEAD, a tiny Range, an open-ended Range read for 256 KB, a range
 * at the end of the file, four parallel ranges) to the stream URL the addon hands out, and reports
 * what came back. That shows the addon and its proxy deliver the file. It does NOT show that a player
 * plays it: confirm that by hand in Stremio Desktop, Nuvio on Windows and Nuvio on iPhone.
 * Nothing secret is printed or saved (links are shown redacted).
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
// Most XHamster videos have no plain links (premium or download-disabled), so look through many entries.
const MAX_ENTRIES = maxArg ? Number(maxArg.slice('--max='.length)) || 40 : 40;

const DELAY_MS = 1500;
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
    r.verdict = `NO STREAMS IN THE FIRST ${tried.length} ENTRIES (premium or download-disabled videos have none; try --max=80)`;
    return r;
  }
  const top = chosen.streams[0];
  const proxied = /\/proxy\/[\w-]+\/[\w-]+$/.test(top.url);
  r.steps.streamResponse = { qualities: chosen.streams.map((s) => s.name), firstUrl: mediaLink.redactUrl(top.url), proxied };

  // 4-5. the requests a player makes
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
    if (r.steps.streamResponse) console.log(`  qualities: ${r.steps.streamResponse.qualities.join(', ')}   proxied: ${r.steps.streamResponse.proxied}`);
    if (r.steps.playerRequests) {
      const p = r.steps.playerRequests;
      console.log(`  HEAD ${p.head.status || p.head.error} | tiny range ${p.tinyRange.status || p.tinyRange.error} | open-ended ${p.openEnded.status || p.openEnded.error} (${p.openEnded.bytesRead} B) | tail ${p.tail.status || p.tail.skipped || p.tail.error} | parallel ${p.parallelStatuses.join(',')}`);
    }
  }
  console.log('\nReport written to:\n  ' + file);
})();
