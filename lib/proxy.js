'use strict';

// Stream proxy for providers whose stream links the player cannot (or may not) use directly:
//   - links that only work for the IP address that asked the site for them (Porntrex: the same link plays in
//     Nuvio on the PC that fetched it and fails in Nuvio on an iPhone), and
//   - links whose CDN insists on a Referer from the site (XHamster: HTTP 403 without one), which Stremio
//     and Nuvio players are not guaranteed to send (see README, "Stream proxy").
// The player talks only to this addon; the addon talks to the site, from its own IP, adding the fixed
// headers the provider declares (its `streamProxy` profile). Nothing from the player except the Range
// header is forwarded, no cookies are sent or stored, and no credentials appear in logs.
//
// Links look like <origin>/proxy/<signature>/<base64url({u: target URL, p: provider name})>. The signature
// is an HMAC with a secret generated when the process starts, so only links this process produced are served
// (this is not an open proxy), and the target host must also belong to the provider's profile. Links stop
// working after a restart; they are short-lived anyway.
//
// Cost: the video bytes flow through the machine running the addon. Fine at home; on a hosted free tier it
// uses that host's outbound bandwidth.

const crypto = require('crypto');
const { Readable } = require('node:stream');
const { redactUrl, describeLink } = require('./media-link');

const SECRET = crypto.randomBytes(32);
const HEADER_TIMEOUT_MS = 30000; // time to receive the response headers; the body then streams freely
const COPIED_RESPONSE_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];

function sign(text) {
  return crypto.createHmac('sha256', SECRET).update(text).digest('base64url');
}

function proxyUrl(origin, url, providerName) {
  const encoded = Buffer.from(JSON.stringify({ u: url, p: providerName })).toString('base64url');
  return `${origin}/proxy/${sign(encoded)}/${encoded}`;
}

// Returns { url, provider } if the signature is valid for the encoded payload, otherwise null.
function verify(signature, encoded) {
  const text = String(encoded);
  const expected = Buffer.from(sign(text));
  const given = Buffer.from(String(signature));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    return payload && typeof payload.u === 'string' && typeof payload.p === 'string'
      ? { url: payload.u, provider: payload.p }
      : null;
  } catch (e) {
    return null;
  }
}

// HLS playlists are never proxied: the proxy relays one file, but the segment links inside a playlist are
// relative to the playlist's own URL, so behind a proxy link they would point at the addon and fail.
// Providers hand playlists out directly.
function isPlaylistUrl(url) {
  try {
    return /\.m3u8(?:\/|$)/i.test(new URL(url).pathname);
  } catch (e) {
    return false;
  }
}

// Rewrites https stream URLs of a {streams: [...]} response to proxy links on `origin` (HLS playlists
// excluded). Without an origin (no request context) the response is returned unchanged.
function proxyStreamUrls(response, origin, providerName) {
  if (!origin || !response || !Array.isArray(response.streams)) {
    return response;
  }
  const streams = response.streams.map((stream) =>
    stream && typeof stream.url === 'string' && /^https:\/\//i.test(stream.url) && !isPlaylistUrl(stream.url)
      ? { ...stream, url: proxyUrl(origin, stream.url, providerName) }
      : stream
  );
  return { ...response, streams };
}

function hostAllowed(hostname, hosts) {
  const host = String(hostname).toLowerCase();
  return (hosts || []).some((h) => host === h || host.endsWith('.' + h));
}

function log(level, fields) {
  console[level](JSON.stringify({ level, handler: 'proxy', ...fields }));
}

// Express handler for GET/HEAD /proxy/:sig/:target.
//   getProfile(providerName) -> { hosts: ['cdn.example'], headers: { Referer: '...' } } or null
function createProxyHandler({ getProfile }) {
  return async function proxyHandler(req, res) {
    const link = verify(req.params.sig, req.params.target);
    const profile = link ? getProfile(link.provider) : null;
    let parsed = null;
    try {
      parsed = link ? new URL(link.url) : null;
    } catch (e) {
      parsed = null;
    }
    if (!link || !profile || !parsed || parsed.protocol !== 'https:' || !hostAllowed(parsed.hostname, profile.hosts)) {
      log('warn', {
        stage: 'proxy.reject',
        reason: !link ? 'bad-signature' : !profile ? 'unknown-provider' : !parsed ? 'bad-url' : 'host-or-scheme-not-allowed',
        provider: link ? link.provider : undefined,
      });
      res.status(404).type('text/plain').send('Not found');
      return;
    }

    const url = link.url;
    const headers = { ...(profile.headers || {}) };
    if (req.headers.range) {
      headers.range = req.headers.range;
    }

    let clientGone = false;
    let timedOut = false;
    const controller = new AbortController();
    res.on('close', () => {
      clientGone = true; // the player went away (or the response finished): stop downloading
      controller.abort();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, HEADER_TIMEOUT_MS);

    let upstream;
    try {
      upstream = await fetch(url, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      if (clientGone && !timedOut) {
        return; // the player gave up before the site answered (seeking, or closing the video): not an error
      }
      log('error', {
        stage: timedOut ? 'proxy.upstream-timeout' : 'proxy.upstream-error',
        provider: link.provider,
        url: redactUrl(url),
        message: error.message,
        code: error.cause && error.cause.code,
      });
      if (!res.headersSent) {
        res.status(502).type('text/plain').send('Bad gateway');
      }
      return;
    }
    clearTimeout(timer);

    if (upstream.status >= 400) {
      const rules = describeLink(url);
      const expired = rules.expired === true && [401, 403, 404, 410].includes(upstream.status);
      log('warn', {
        stage: expired ? 'proxy.link-expired' : 'proxy.upstream-refused',
        provider: link.provider,
        status: upstream.status,
        url: redactUrl(url),
        refererSent: Boolean(profile.headers && profile.headers.Referer),
        rules, // expiry time, connection limit, whether the link names an IP / a Referer rule: no secret values
      });
      if (upstream.body) {
        upstream.body.cancel().catch(() => {});
      }
      // 410 tells the player the link itself is stale; any other refusal is passed through unchanged.
      res.status(expired ? 410 : upstream.status).end();
      return;
    }

    // One line when playback starts (no Range, or a Range from 0), so the log shows that players reach the
    // proxy and are served; seeks are not logged.
    if (!req.headers.range || /^bytes=0-/.test(req.headers.range)) {
      log('info', { stage: 'proxy.served', provider: link.provider, status: upstream.status, method: req.method });
    }

    res.status(upstream.status);
    const encoded = !!upstream.headers.get('content-encoding');
    for (const name of COPIED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value && !(encoded && (name === 'content-length' || name === 'content-range'))) {
        res.setHeader(name, value);
      }
    }

    if (!upstream.body || req.method === 'HEAD') {
      res.end();
      return;
    }
    const body = Readable.fromWeb(upstream.body);
    body.on('error', () => res.destroy());
    body.pipe(res);
  };
}

module.exports = { sign, verify, proxyUrl, proxyStreamUrls, createProxyHandler };
