#!/usr/bin/env node

const serveHTTP = require('./server-sdk');
const addonInterface = require('./addon');

const port = process.env.PORT || 49581;
// 0.0.0.0 so other devices on the network (and hosting platforms such as Render) can reach the
// addon. Set HOST=127.0.0.1 to accept connections from this computer only.
const host = process.env.HOST || '0.0.0.0';
// Optional private access: when set, the addon is served only under /<ACCESS_TOKEN>/ (see lib/access.js).
const accessToken = process.env.ACCESS_TOKEN || undefined;
const SHUTDOWN_TIMEOUT_MS = 10000;

// Promise.resolve().then(...) so that a configuration error thrown by serveHTTP (for example a
// too-short ACCESS_TOKEN) is handled by the same .catch below.
Promise.resolve()
  .then(() => serveHTTP(addonInterface, { port, host, accessToken }))
  .then(({ server }) => {
    let shuttingDown = false;
    const shutdown = (signal) => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      console.log(JSON.stringify({ level: 'info', message: 'shutting down', signal }));
      server.close(() => process.exit(0));
      // Do not wait forever for open connections.
      setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  })
  .catch((error) => {
    console.error(JSON.stringify({
      level: 'error',
      message: 'server failed to start',
      error: error.message,
      code: error.code,
    }));
    process.exit(1);
  });
