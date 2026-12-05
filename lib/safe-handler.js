'use strict';

// Wraps an addon handler so that a provider failure never reaches Stremio as an
// undefined/invalid response. The failure is logged (structured, one JSON line) and a
// valid empty response is returned instead.
//
//   kind     'catalog' | 'meta' | 'stream' (used in the log line only)
//   fallback function returning a fresh empty response, e.g. () => ({ metas: [] })
//   fn       the real handler: (args) => Promise<response>
//   isValid  optional shape check on a non-null object response, e.g.
//            (r) => Array.isArray(r.metas); an invalid shape is treated like a failure

function logFailure(kind, args, error) {
  const stack = error && error.stack ? error.stack.split('\n').slice(0, 3).join(' | ') : undefined;
  console.error(JSON.stringify({
    level: 'error',
    handler: kind,
    type: args && args.type,
    id: args && args.id,
    message: error && error.message ? error.message : String(error),
    stack,
  }));
}

function safeHandler(kind, fallback, fn, isValid) {
  return async function handler(args) {
    try {
      const response = await fn(args);
      if (response && typeof response === 'object' && (!isValid || isValid(response))) {
        return response;
      }
      logFailure(kind, args, new Error('provider returned no valid response'));
      return fallback();
    } catch (error) {
      logFailure(kind, args, error);
      return fallback();
    }
  };
}

module.exports = { safeHandler };
