'use strict';

// Per-request context. The HTTP layer records the address the client used to reach the addon
// (scheme, host and, with ACCESS_TOKEN, the secret path prefix); code further down the call chain
// (handlers, providers) can read it without the request object being passed around.

const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

// Runs fn with the given origin as the current request's context.
function runWithOrigin(origin, fn) {
  return storage.run({ origin }, fn);
}

// The addon's own base address for the current request (for example "http://192.168.1.20:49581"),
// or undefined outside a request (unit tests, scripts).
function getOrigin() {
  const store = storage.getStore();
  return store ? store.origin : undefined;
}

module.exports = { runWithOrigin, getOrigin };
