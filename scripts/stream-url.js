#!/usr/bin/env node
/*
 * Prints ONE fresh, complete stream URL from the running local addon, so you can test whether
 * the link is tied to this PC's IP address (important for hosting on Render: the addon would
 * fetch links from Render's IP, while your phone plays them from its own).
 *
 * Usage (addon running via yarn start):
 *   node stream-url.js eporner        (also: xvideos, porntrex, xhamster)
 *   node stream-url.js eporner --base=http://127.0.0.1:49581
 *
 * Then, on a phone using MOBILE DATA (Wi-Fi switched off, so its public IP differs from this PC's),
 * paste the URL into the browser:
 *   - the video starts / the playlist or file downloads  -> the link is NOT tied to your PC's IP
 *   - HTTP 403 / access denied                            -> the link IS tied to the IP that requested it
 * The URL contains tokens: keep it to yourself and do not post it.
 */
'use strict';

const args = process.argv.slice(2);
const baseArg = args.find((a) => a.startsWith('--base='));
const base = (baseArg ? baseArg.slice('--base='.length) : 'http://127.0.0.1:49581').replace(/\/$/, '');
const provider = args.find((a) => !a.startsWith('--'));
const enc = encodeURIComponent;

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(40000) });
  return res.json();
}

(async () => {
  if (!provider) {
    console.error('Usage: node stream-url.js <provider>   (eporner, xvideos, porntrex, xhamster)');
    process.exit(1);
  }
  let manifest;
  try {
    manifest = await getJson(`${base}/manifest.json`);
  } catch (e) {
    console.error(`Could not reach ${base}. Is the addon running (yarn start)?`);
    process.exit(1);
  }
  const catalog = manifest.catalogs.find((c) => c.id.split('.')[0] === provider);
  if (!catalog) {
    console.error('Unknown provider. Known: ' + [...new Set(manifest.catalogs.map((c) => c.id.split('.')[0]))].join(', '));
    process.exit(1);
  }

  const { metas } = await getJson(`${base}/catalog/movie/${enc(catalog.id)}.json`);
  for (const entry of (metas || []).slice(0, 10)) {
    const { streams } = await getJson(`${base}/stream/movie/${enc(entry.id)}.json`);
    if (streams && streams.length) {
      console.log(`provider : ${provider}`);
      console.log(`video    : ${entry.name}`);
      console.log(`quality  : ${streams[0].name}`);
      console.log(`created  : ${new Date().toISOString()} (links expire; test within a few minutes)`);
      console.log('\nURL to open on the phone (mobile data, Wi-Fi off):\n');
      console.log(streams[0].url);
      return;
    }
  }
  console.error('No entry among the first 10 had a stream. Try again or another provider.');
  process.exit(1);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
