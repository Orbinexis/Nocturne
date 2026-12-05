'use strict';

// Protocol-level checks applied to every provider response before it reaches Stremio, so one
// provider returning a half-empty object (for example after a failed page) cannot reach the client.

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

// A meta is either empty ({}, the deliberate "nothing here" answer) or has at least an id and a name.
function isValidMeta(meta) {
  if (meta === null || typeof meta !== 'object') {
    return false;
  }
  if (Object.keys(meta).length === 0) {
    return true;
  }
  return isNonEmptyString(meta.id) && isNonEmptyString(meta.name);
}

// This addon only serves direct http(s) URLs (no torrents, no YouTube ids).
function isPlayableStream(stream) {
  return !!stream && typeof stream.url === 'string' && /^https?:\/\//i.test(stream.url);
}

function dropInvalid(kind, items, isValid) {
  const kept = items.filter(isValid);
  if (kept.length !== items.length) {
    console.warn(JSON.stringify({
      level: 'warn',
      handler: kind,
      message: `dropped ${items.length - kept.length} invalid ${kind === 'stream' ? 'streams' : 'catalog entries'}`,
    }));
  }
  return kept;
}

// {streams: [...]} -> same response without streams that have no usable URL.
function sanitizeStreams(response) {
  if (!response || !Array.isArray(response.streams)) {
    return response;
  }
  return { ...response, streams: dropInvalid('stream', response.streams, isPlayableStream) };
}

// {metas: [...]} -> same response without entries that have no id or no name.
function sanitizeCatalog(response) {
  if (!response || !Array.isArray(response.metas)) {
    return response;
  }
  const valid = (m) => !!m && isNonEmptyString(m.id) && isNonEmptyString(m.name);
  return { ...response, metas: dropInvalid('catalog', response.metas, valid) };
}

module.exports = { isValidMeta, isPlayableStream, sanitizeStreams, sanitizeCatalog };
