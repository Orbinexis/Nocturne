#!/usr/bin/env node
/*
 * Phase Six smoke test: exercises a RUNNING addon over HTTP against the real sites.
 *
 * Start the addon first (yarn start in Sources/onlyporn), then, from this folder:
 *   node smoke.js                    one catalog per provider
 *   node smoke.js xhamster eporner   only these providers
 *   node smoke.js --base=http://192.168.1.20:49581   test another address
 *
 * For each provider it requests a catalog page, a second catalog page (pagination), then up to
 * 5 entries through /meta and /stream (premium entries often have no streams), and checks that
 * the first stream URL is reachable (m3u8 playlist, or a 2-byte range request for MP4; the
 * body is never downloaded). Plain requests only: no browser impersonation, no challenge
 * solving, no Referer tricks. "Reachable" is not "plays in Stremio"; that is checked by hand.
 */
'use strict';

const fs = require('fs');
const path = require('path');

if (parseInt(process.versions.node, 10) < 18) {
  console.error(`Node 18+ is required (found ${process.version}).`);
  process.exit(1);
}

const args = process.argv.slice(2);
const baseArg = args.find((a) => a.startsWith('--base='));
const base = (baseArg ? baseArg.slice('--base='.length) : 'http://127.0.0.1:49581').replace(/\/$/, '');
const only = args.filter((a) => !a.startsWith('--'));

const DELAY_MS = 1500;
const TIMEOUT_MS = 40000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const enc = encodeURIComponent;

function stripQuery(u) {
  try {
    const x = new URL(u);
    x.search = '';
    x.hash = '';
    return x.toString();
  } catch (e) {
    return String(u).slice(0, 160);
  }
}

const errText = (e) => `${e.name}: ${e.message}` + (e.cause && e.cause.code ? ` (${e.cause.code})` : '');

async function getJson(url) {
  const started = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch (e) {
      body = null;
    }
    return { status: res.status, ms: Date.now() - started, body };
  } catch (e) {
    return { error: errText(e) };
  }
}

// Reachability of a stream URL without downloading media.
async function checkStream(url) {
  try {
    if (/\.m3u8/i.test(url)) {
      const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await res.text();
      return { kind: 'm3u8', status: res.status, ok: text.trimStart().startsWith('#EXTM3U') };
    }
    const res = await fetch(url, { headers: { Range: 'bytes=0-1' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const info = { kind: 'media', status: res.status, contentType: res.headers.get('content-type') };
    if (res.body) await res.body.cancel();
    info.ok = (res.status === 200 || res.status === 206) && /video|octet-stream|mpegurl/i.test(info.contentType || '');
    return info;
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

async function smoke(catalog) {
  const r = { catalog: catalog.id };

  const page1 = await getJson(`${base}/catalog/movie/${enc(catalog.id)}.json`);
  const metas = (page1.body && page1.body.metas) || [];
  r.catalogPage = { status: page1.status || null, error: page1.error || null, entries: metas.length };
  if (!metas.length) return r;

  await sleep(DELAY_MS);
  const page2 = await getJson(`${base}/catalog/movie/${enc(catalog.id)}/skip=${metas.length}.json`);
  const metas2 = (page2.body && page2.body.metas) || [];
  const seen = new Set(metas.map((m) => m.id));
  r.page2 = { status: page2.status || null, entries: metas2.length, overlapWithPage1: metas2.filter((m) => seen.has(m.id)).length };

  r.entries = [];
  for (const entry of metas.slice(0, 5)) {
    await sleep(DELAY_MS);
    const item = { id: stripQuery(entry.id) };
    const meta = await getJson(`${base}/meta/movie/${enc(entry.id)}.json`);
    item.meta = { status: meta.status || null, error: meta.error || null, name: !!(meta.body && meta.body.meta && meta.body.meta.name) };

    await sleep(DELAY_MS);
    const stream = await getJson(`${base}/stream/movie/${enc(entry.id)}.json`);
    const streams = (stream.body && stream.body.streams) || [];
    item.streams = { status: stream.status || null, error: stream.error || null, count: streams.length };
    if (streams.length) {
      await sleep(DELAY_MS);
      item.firstStream = { name: streams[0].name, url: stripQuery(streams[0].url), ...(await checkStream(streams[0].url)) };
    }
    r.entries.push(item);
    if (item.firstStream && item.firstStream.ok) break;
  }
  return r;
}

function verdict(r) {
  if (r.catalogPage.error) return 'SERVER UNREACHABLE';
  if (r.catalogPage.status !== 200) return `CATALOG HTTP ${r.catalogPage.status}`;
  if (!r.catalogPage.entries) return 'CATALOG EMPTY';
  if (r.page2 && r.page2.entries && r.page2.overlapWithPage1 === r.page2.entries) return 'PAGE 2 REPEATS PAGE 1';
  const withMeta = r.entries.filter((e) => e.meta.name);
  if (!withMeta.length) return 'NO ENTRY HAD A USABLE META';
  const withStreams = r.entries.filter((e) => e.streams.count > 0);
  if (!withStreams.length) return 'NO STREAMS RETURNED';
  if (!withStreams.some((e) => e.firstStream && e.firstStream.ok)) return 'STREAM URL NOT REACHABLE';
  return 'END TO END OK (not a playback test)';
}

(async () => {
  const manifest = await getJson(`${base}/manifest.json`);
  if (!manifest.body || !manifest.body.catalogs) {
    console.error(`Could not read ${base}/manifest.json (${manifest.error || 'HTTP ' + manifest.status}). Is the addon running (yarn start)?`);
    process.exit(1);
  }

  // One catalog per provider: the provider is the part of the id before the first ".".
  const chosen = new Map();
  for (const c of manifest.body.catalogs) {
    const provider = c.id.split('.')[0];
    if (!chosen.has(provider) && (!only.length || only.includes(provider))) chosen.set(provider, c);
  }
  if (!chosen.size) {
    console.error('No matching catalogs. Known: ' + [...new Set(manifest.body.catalogs.map((c) => c.id.split('.')[0]))].join(', '));
    process.exit(1);
  }

  const results = [];
  for (const [provider, catalog] of chosen) {
    console.log(`testing ${provider} (${catalog.id}) ...`);
    const r = await smoke(catalog);
    r.provider = provider;
    r.verdict = verdict(r);
    results.push(r);
    await sleep(DELAY_MS);
  }

  const outDir = path.join(__dirname, 'output', `smoke-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'smoke.json'), JSON.stringify({ base, when: new Date().toISOString(), nodeVersion: process.version, results }, null, 2), 'utf8');

  console.table(results.map((r) => ({
    provider: r.provider,
    verdict: r.verdict,
    entries: r.catalogPage.entries,
    page2: r.page2 ? `${r.page2.entries} (overlap ${r.page2.overlapWithPage1})` : '-',
    tried: r.entries ? r.entries.length : 0,
    streams: r.entries ? Math.max(0, ...r.entries.map((e) => e.streams.count)) : 0,
  })));
  console.log('Output written to:\n  ' + outDir);
})();
