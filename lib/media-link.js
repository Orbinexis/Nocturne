'use strict';

// Helpers for stream links that carry their access rules in the URL itself. XHamster's CDN links look like
//   https://video5.xhmediacdn.com/key=<signature>,end=<unix time>,limit=3/data=<IP>-dvp/referer=force,.xhcdn.com,.xhamster.com/.../720p.h264.mp4
// i.e. a signature, an expiry time, a connection limit, an IP binding and a Referer rule, all in the path.
// Nothing here ever returns or logs the signature or the IP.

// URL for logs and diagnostics: no query string, no fragment, and every path segment that looks like a
// credential (anything containing "=", such as "key=...,end=..." or "data=<IP>-dvp") replaced by <token>.
function redactUrl(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.split('/').map((segment) => (segment.includes('=') ? '<token>' : segment)).join('/');
    return `${u.origin}${path}`;
  } catch (e) {
    return String(url).split(/[?#]/)[0];
  }
}

// What the URL says about its own access rules, without exposing any secret value.
//   expiresAt / expired / secondsLeft   from "end=<unix seconds>"
//   concurrentLimit                     from "limit=<n>"
//   ipBound                             a "data=" segment that contains an IP address
//   refererRule                         a "referer=" segment
function describeLink(url, now = Date.now()) {
  let path;
  try {
    path = new URL(url).pathname;
  } catch (e) {
    return {};
  }
  const number = (name) => {
    const match = new RegExp(`(?:^|[/,])${name}=(\\d+)`).exec(path);
    return match ? Number(match[1]) : null;
  };
  const end = number('end');
  return {
    expiresAt: end ? new Date(end * 1000).toISOString() : null,
    expired: end ? end * 1000 <= now : null,
    secondsLeft: end ? Math.round((end * 1000 - now) / 1000) : null,
    concurrentLimit: number('limit'),
    ipBound: /(?:^|\/)data=[^/]*(?:\d+\.\d+\.\d+\.\d+|[0-9a-f]*:[0-9a-f:]+)/i.test(path),
    refererRule: /(?:^|\/)referer=/.test(path),
  };
}

module.exports = { redactUrl, describeLink };
