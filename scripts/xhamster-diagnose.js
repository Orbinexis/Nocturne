#!/usr/bin/env node
/*
 * XHamster 403 investigation: talks to the site directly, without the addon, to find out exactly what
 * the CDN needs before it serves a video file.
 *
 *   node xhamster-diagnose.js
 *
 * Stages: 1 catalog page -> 2 find a video that has plain MP4 links (premium ones have none) ->
 *         3 what the link itself says about its access rules -> 4 header matrix (one tiny Range
 *         request per header set) -> 5 connection limit -> 6 player-like requests -> 7 expiry.
 * Needs `yarn install` in Sources/onlyporn once. Plain requests only: the only header varied is Referer
 * (and Origin in one variant); no cookies are sent, no browser User-Agent is faked. Nothing secret is
 * printed or saved: links are shown redacted and cookie VALUES are never read. Report goes to
 * output/xhamster-diagnose-<time>.json.
 *
 * What a single machine cannot show: whether the link is bound to the requesting IP (the link names
 * the IP it was issued to; the check that matters is a request from a different IP, which the addon's
 * proxy makes irrelevant).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
  console.error('Run `yarn install --frozen-lockfile` in Sources/onlyporn first.');
  process.exit(1);
}
delete process.env.WRITE_KEY;
process.env.LOG_ENABLED = 'false';

const create = require(path.join(ROOT, 'provider', 'xhamster'));
const { redactUrl, describeLink } = require(path.join(ROOT, 'lib', 'media-link'));

const DELAY_MS = 1500;
const TIMEOUT_MS = 30000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errText = (e) => `${e.name}: ${e.message}` + (e.cause && e.cause.code ? ` (${e.cause.code})` : '');

async function getText(url) {
  const attempt = async () => {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: res.status, body: await res.text() };
  };
  try {
    return await attempt();
  } catch (e) {
    if (e.cause && /ECONNRESET|UND_ERR_SOCKET/.test(e.cause.code || '')) {
      await sleep(500);
      return attempt();
    }
    throw e;
  }
}

// One Range request; reads at most `readBytes` of the body (0 = none) and never keeps it.
async function probe(url, headers, readBytes = 0) {
  const started = Date.now();
  try {
    const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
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
    return {
      status: res.status,
      contentType: res.headers.get('content-type'),
      contentRange: res.headers.get('content-range'),
      acceptRanges: res.headers.get('accept-ranges'),
      setsCookie: res.headers.has('set-cookie'), // only whether, never the value
      bytesRead,
      ms: Date.now() - started,
    };
  } catch (e) {
    return { error: errText(e) };
  }
}

const okStatus = (r) => r && (r.status === 200 || r.status === 206);

(async () => {
  const report = { when: new Date().toISOString(), nodeVersion: process.version, stages: {} };
  const provider = create();
  const say = (s = '') => console.log(s);

  // 1. Catalog
  say('1. catalog page');
  const listing = await getText(provider.getInitialUrl('xhamster.hd+'));
  const entries = provider.getCatalogMetas(listing.body);
  report.stages.catalog = { status: listing.status, entries: entries.length };
  say(`   HTTP ${listing.status}, ${entries.length} entries`);
  if (!entries.length) {
    say('   No entries: nothing more to test (blocked, changed layout, or offline).');
    return save(report);
  }

  // 2. Extraction: first entry with plain MP4 links
  say('2. extraction (premium or download-disabled videos have no plain links)');
  let chosen = null;
  const tried = [];
  for (const entry of entries.slice(0, 12)) {
    await sleep(DELAY_MS);
    try {
      const page = await getText(entry.id);
      const meta = provider.parseVideoPage({ id: entry.id, html: page.body });
      const sources = meta.extra.mp4Sources;
      tried.push({ id: redactUrl(entry.id), sources: sources.length });
      if (sources.length) {
        chosen = { entry, sources };
        break;
      }
    } catch (e) {
      tried.push({ id: redactUrl(entry.id), error: errText(e) });
    }
  }
  report.stages.extraction = { tried, found: !!chosen };
  say(`   tried ${tried.length} video page(s): ${tried.map((t) => (t.error ? 'error' : t.sources + ' link(s)')).join(', ')}`);
  if (!chosen) {
    say('   No video with plain MP4 links among the first 12: try again later or see the premium note in the README.');
    return save(report);
  }
  const top = chosen.sources[0];
  say(`   using ${top.quality} of ${redactUrl(chosen.entry.id)} (${chosen.sources.map((s) => s.quality).join(', ')} available)`);

  // 3. What the link says about itself
  const rules = describeLink(top.url);
  report.stages.link = { host: new URL(top.url).hostname, url: redactUrl(top.url), rules };
  say('3. the link itself (no secret values shown)');
  say(`   host ${report.stages.link.host}`);
  say(`   ${JSON.stringify(rules)}`);
  if (rules.expired) say('   WARNING: this link is already expired; a 403 is expected whatever headers are sent.');

  // 4. Header matrix
  say('4. header matrix: one Range bytes=0-1 request per header set, no cookies');
  const pageUrl = chosen.entry.id;
  const matrix = [
    ['A  no Referer (what a bare player sends)', {}],
    ['B  Referer: https://xhamster.com/', { Referer: 'https://xhamster.com/' }],
    ['C  Referer: the video page URL', { Referer: pageUrl }],
    ['D  Referer + Origin: https://xhamster.com', { Referer: 'https://xhamster.com/', Origin: 'https://xhamster.com' }],
  ];
  const results = {};
  for (const [label, extra] of matrix) {
    await sleep(DELAY_MS);
    results[label] = await probe(top.url, { Range: 'bytes=0-1', ...extra });
    const r = results[label];
    say(`   ${label.padEnd(44)} -> ${r.error ? r.error : `HTTP ${r.status}  ${r.contentType || ''}  ${r.contentRange || ''}${r.setsCookie ? '  (sets a cookie)' : ''}`}`);
  }
  report.stages.headerMatrix = results;

  const labels = Object.keys(results);
  const noReferer = results[labels[0]];
  const working = labels.find((l) => okStatus(results[l]));
  let conclusion;
  if (okStatus(noReferer)) {
    conclusion = 'The CDN served the file WITHOUT a Referer from this machine. The Referer is not what blocks players here; look at IP binding, the connection limit, link expiry or the client (stages 5-7, and the player error text).';
  } else if (working) {
    conclusion = `The CDN refuses without a Referer and accepts header set "${working.slice(0, 1)}". No cookie or session was needed (no cookie was sent). Players must send that header, or the addon must (proxy).`;
  } else {
    conclusion = 'No tested header set was accepted. The Referer alone is not enough from this machine: suspect an expired or already-used link, the IP binding, the connection limit, or a requirement not tested here (User-Agent, cookies).';
  }
  report.stages.conclusion = conclusion;
  say(`   => ${conclusion}`);

  if (working) {
    const headers = Object.fromEntries(Object.entries(matrix.find(([l]) => l === working)[1]));

    // 5. Connection limit
    say(`5. connection limit (the link says limit=${rules.concurrentLimit}): 4 at once, then 4 in a row, header set ${working.slice(0, 1)}`);
    const ranges = ['bytes=0-1', 'bytes=1000-1001', 'bytes=2000-2001', 'bytes=3000-3001'];
    await sleep(DELAY_MS);
    const parallel = await Promise.all(ranges.map((range) => probe(top.url, { Range: range, ...headers })));
    const sequential = [];
    for (const range of ranges) {
      sequential.push(await probe(top.url, { Range: range, ...headers }));
    }
    report.stages.connectionLimit = { parallel: parallel.map((r) => r.status || r.error), sequential: sequential.map((r) => r.status || r.error) };
    say(`   parallel   : ${report.stages.connectionLimit.parallel.join(', ')}`);
    say(`   sequential : ${report.stages.connectionLimit.sequential.join(', ')}`);
    if (parallel.some((r) => !okStatus(r)) && sequential.every(okStatus)) {
      say('   => short requests succeed one by one but fail in parallel: the connection limit is enforced. The proxy must keep upstream connections at or below the limit.');
    } else if (parallel.every(okStatus)) {
      say('   => no refusals with 4 short parallel requests (long-lived connections may behave differently).');
    }

    // 6. Player-like requests
    say('6. player-like requests (header set ' + working.slice(0, 1) + ')');
    const total = Number((/\/(\d+)$/.exec(results[working].contentRange || '') || [])[1]) || 0;
    await sleep(DELAY_MS);
    const open = await probe(top.url, { Range: 'bytes=0-', ...headers }, 262144);
    say(`   open-ended range, first 256 KB : HTTP ${open.status}, read ${open.bytesRead} bytes`);
    let tail = null;
    if (total > 70000) {
      await sleep(DELAY_MS);
      tail = await probe(top.url, { Range: `bytes=${total - 65536}-`, ...headers }, 65536);
      say(`   last 64 KB (index at the end)  : HTTP ${tail.status}, read ${tail.bytesRead} bytes`);
    }
    report.stages.playerLike = { totalBytes: total, open, tail };
  }

  // 7. Expiry
  say('7. expiry');
  say(rules.secondsLeft === null ? '   the link names no expiry' : `   link expires ${rules.expiresAt} (${rules.secondsLeft} s from now)`);

  return save(report);
})().catch((e) => {
  console.error('Stopped: ' + errText(e));
  process.exit(1);
});

function save(report) {
  const dir = path.join(__dirname, 'output');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `xhamster-diagnose-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
  console.log('\nReport written to:\n  ' + file);
}
