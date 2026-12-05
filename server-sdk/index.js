const express = require('express');
const fs = require('fs');
const path = require('path');
const landingTemplate = require('stremio-addon-sdk/src/landingTemplate');
const getRouter = require('stremio-addon-sdk/src/getRouter');
const opn = require('opn');
const requestIp = require('request-ip');
const qs = require('qs');
const { track } = require('../analytics');
const { addonEnabled } = require('../catalog');
const { requireAccessToken } = require('../lib/access');
const { runWithOrigin } = require('../lib/context');
const { createProxyHandler } = require('../lib/proxy');
const { getProviderByName } = require('../provider');

function serveHTTP(addonInterface, opts = {}) {
    if (addonInterface.constructor.name !== 'AddonInterface') {
        throw new Error('first argument must be an instance of AddonInterface');
    }
    const app = express();

    // Liveness check for hosting platforms and local scripts. No secrets, no provider calls.
    app.get('/health', (_, res) => {
        res.json({
            status: 'ok',
            name: addonInterface.manifest.name,
            version: addonInterface.manifest.version,
            uptimeSeconds: Math.round(process.uptime()),
        });
    });

    // Each request carries the address the client used to reach the addon (scheme, host, and the
    // secret path prefix when ACCESS_TOKEN is set). Providers whose stream links only work for this
    // machine's IP use it to hand out proxy links on that same address (see lib/proxy.js).
    app.use((req, res, next) => {
        const host = req.get('host');
        if (!host) {
            next();
            return;
        }
        const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
        const proto = forwarded === 'https' || forwarded === 'http' ? forwarded : req.protocol;
        const prefix = opts.accessToken ? `/${opts.accessToken}` : '';
        runWithOrigin(`${proto}://${host}${prefix}`, next);
    });

    // Private access: with an access token, everything except /health lives under /<token>/.
    // Throws (and so rejects the returned promise) if the token is too short or has odd characters.
    if (opts.accessToken) {
        app.use(requireAccessToken(opts.accessToken));
    }

    // Stream proxy: only links this process signed itself, only for providers that declare a
    // streamProxy profile, and only towards that profile's hosts.
    app.get('/proxy/:sig/:target', createProxyHandler({
        getProfile: (providerName) => {
            const provider = getProviderByName(providerName);
            return provider ? provider.streamProxy : null;
        },
    }));

    const router = getRouter(addonInterface);
    app.use('/:resource/:type/:id/:extra?.json', (req, res, next) => {
        const { resource, type, id } = req.params;
        if (addonEnabled(id)) {
            const extra = req.params.extra ? qs.parse(req.params.extra) : {};
            const clientIp = requestIp.getClientIp(req);
            const properties = {
                id,
                clientIp,
                extra,
                resource,
                type,
            };
            track(resource, properties);
        }
        if (opts.cache) res.setHeader('cache-control', 'max-age=' + opts.cache);
        next();
    });
    app.use(router);

    // serve static dir
    if (opts.static) {
        const location = path.join(process.cwd(), opts.static);
        if (!fs.existsSync(location))
            throw new Error('directory to serve does not exist');
        app.use(opts.static, express.static(location));
    }

    // landing page
    const landingHTML = landingTemplate(addonInterface.manifest);
    app.get('/', (_, res) => {
        res.setHeader('content-type', 'text/html');
        res.end(landingHTML);
    });

    // opts.host (HOST env in server.js) selects the interface; unset keeps Node's default.
    const server = opts.host ? app.listen(opts.port, opts.host) : app.listen(opts.port);
    return new Promise(function(resolve, reject) {
        server.on('listening', function() {
            const port = server.address().port;
            const prefix = opts.accessToken ? `/${opts.accessToken}` : '';
            const url = `http://127.0.0.1:${port}${prefix}/manifest.json`;
            // The access token is a secret: never print it (hosting platforms keep logs elsewhere).
            console.log(
                'HTTP addon accessible at:',
                opts.accessToken ? `http://127.0.0.1:${port}/<ACCESS_TOKEN>/manifest.json` : url
            );
            if (process.argv.includes('--launch')) {
                const base = 'https://staging.strem.io#';
                //const base = 'https://app.strem.io/shell-v4.4#'
                const installUrl = `${base}?addonOpen=${encodeURIComponent(url)}`;
                opn(installUrl);
            }
            if (process.argv.includes('--install')) {
                opn(url.replace('http://', 'stremio://'));
            }
            resolve({ url, server });
        });
        server.on('error', reject);
    });
}

module.exports = serveHTTP;
