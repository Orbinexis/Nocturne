'use strict';

// Private access: when ACCESS_TOKEN is set, the whole addon is served under /<ACCESS_TOKEN>/ and
// every other path (except /health) answers 404. Stremio and Nuvio build every request URL
// (catalog, meta, stream) from the manifest URL they were given, so a secret path segment in the
// manifest URL carries through without any client-side authentication support. This is the same
// pattern configurable addons use (a config segment in the path).
//
// Limits (also see SECURITY.md): the token is part of the URL, so anyone who has the URL has full
// access; the URL is stored by the client apps (and typically synced with the client's account);
// and it is not protected by anything except being unguessable. Rotate it by changing the
// environment variable and reinstalling the addon.

const crypto = require('crypto');

const MIN_TOKEN_LENGTH = 24;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/; // URL-safe: nothing that needs escaping in a path

const HOW_TO_GENERATE = 'node -e "console.log(require(\'crypto\').randomBytes(24).toString(\'base64url\'))"';

function validateAccessToken(token) {
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH || !TOKEN_PATTERN.test(token)) {
    throw new Error(
      `ACCESS_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters from A-Z a-z 0-9 - _ ` +
      `(generate one with: ${HOW_TO_GENERATE})`
    );
  }
  return token;
}

// Express middleware: lets a request through only if its first path segment is the token, and
// strips that segment so the rest of the app sees the normal paths (/manifest.json, /catalog/...).
function requireAccessToken(token) {
  validateAccessToken(token);
  const expected = Buffer.from(token);

  return function accessGuard(req, res, next) {
    const rest = req.url.slice(1); // drop the leading "/"
    const end = rest.search(/[/?#]/);
    const first = end === -1 ? rest : rest.slice(0, end);
    const given = Buffer.from(first);
    const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
    if (!ok) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    // "/TOKEN" -> "/", "/TOKEN/" -> "/", "/TOKEN/a/b?x=1" -> "/a/b?x=1", "/TOKEN?x=1" -> "/?x=1"
    const tail = end === -1 ? '' : rest.slice(rest[end] === '/' ? end + 1 : end);
    req.url = '/' + tail;
    next();
  };
}

module.exports = { MIN_TOKEN_LENGTH, validateAccessToken, requireAccessToken };
