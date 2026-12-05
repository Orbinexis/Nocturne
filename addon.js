const { addonBuilder } = require('stremio-addon-sdk');
const { loadProvider } = require('./provider');
const packageInfo = require('./package.json');
const { catalogs } = require('./catalog');
const logger = require('./logger');
const { safeHandler } = require('./lib/safe-handler');
const { isValidMeta, sanitizeStreams, sanitizeCatalog } = require('./lib/validate');
const { getOrigin } = require('./lib/context');
const { proxyStreamUrls } = require('./lib/proxy');

const manifest = {
  id: 'org.nocturne.catalogue',
  version: packageInfo.version,

  name: 'Nocturne',
  description: packageInfo.description,


  resources: ['catalog', 'stream', 'meta'],

  types: ['movie'],

  catalogs,

  behaviorHints: {
    adult: true,
  },
};

const builder = new addonBuilder(manifest);

// Each handler logs a provider failure and returns a valid empty response instead of
// resolving to undefined (which Stremio shows as "Failed to load" with no cause in the logs).
builder.defineCatalogHandler(
  safeHandler(
    'catalog',
    () => ({ metas: [] }),
    (args) => Promise.resolve(loadProvider(args.id).handleCatalog(args)).then(sanitizeCatalog),
    (response) => Array.isArray(response.metas)
  )
);

builder.defineStreamHandler(
  safeHandler(
    'stream',
    () => ({ streams: [] }),
    (args) => {
      const provider = loadProvider(args.id);
      return Promise.resolve(provider.handleStream(args))
        .then(sanitizeStreams)
        // Providers that declare a streamProxy profile (links tied to this machine's IP, or needing a
        // Referer) get proxy links on the address the client used; PROXY_STREAMS=false switches it off.
        .then((response) => (provider.streamProxy && process.env.PROXY_STREAMS !== 'false'
          ? proxyStreamUrls(response, getOrigin(), provider.getName())
          : response));
    },
    (response) => Array.isArray(response.streams)
  )
);

builder.defineMetaHandler(
  safeHandler(
    'meta',
    () => ({ meta: {} }),
    (args) => loadProvider(args.id).handleMeta(args),
    (response) => isValidMeta(response.meta)
  )
);

console.info({ version: manifest.version });

module.exports = builder.getInterface();
