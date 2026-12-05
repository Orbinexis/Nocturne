# Notices and attribution

## Where this code comes from

Nocturne is derived from **onlyporn** by **Mast3rCh1ef**
(<https://github.com/Mast3rCh1ef/onlyporn>), version 0.4.10 at the time of the fork. The upstream
project is a Stremio addon; its server structure, provider classes, catalog definitions and models
are the starting point of this repository.

## Upstream licence status (please read)

- The upstream `package.json` declares `"license": "MIT"`.
- The upstream repository contains **no LICENSE file and no copyright notice**. This was checked in
  the local clone used for this work and confirmed by the person maintaining Nocturne.
- The MIT licence asks that its copyright line and permission notice accompany copies of the code.
  For the upstream code that text is not available, so it cannot be reproduced here, and nothing in
  this repository claims to grant rights to the upstream code.

What this means in practice: until the upstream author adds a LICENSE file or confirms the terms
(for example by answering an issue on their repository), treat Nocturne as a **private, personal-use**
repository. Do not publish or redistribute it. Once the author confirms the licence, add their
copyright line and permission notice to this file and the point above is settled.

This is a record of the situation, not legal advice.

## What the Nocturne licence covers

The `LICENSE` file (MIT, copyright 2026 RocinanteX-wing) covers only the original work added in this
repository. That is:

- the offline test suite (`test/`), including the saved-page fixtures
- `lib/safe-handler.js`, `lib/validate.js` and `lib/access.js` (response safety nets and private access)
- `lib/proxy.js`, `lib/context.js` and `lib/media-link.js` (the stream proxy for links a player cannot use
  directly, per-request context, and credential-safe log redaction)
- the changes to the shared fetch code (timeouts, one retry on connection resets, hostname routing,
  URL redaction in logs)
- the XHamster parser rewrite and the XVideos and Porntrex fixes
- the `/health` endpoint, graceful shutdown and the diagnostic scripts in `scripts/`
- this documentation

## Third-party packages

Dependencies installed by `yarn` (Express, cheerio, stremio-addon-sdk, and others) keep their own
licences, which are included in their packages under `node_modules/`.

## Removed on purpose

- **MissAV**: its domain now shows a legal seizure notice, so the provider was not carried over.
- **SpankBang browser-header replay**: removed; it did not get past the site's bot challenge, and
  impersonating a browser to defeat one is out of scope for this project.
- **Upstream telemetry** is off unless `WRITE_KEY` is set, and the upstream author's hosted-addon URL
  and image assets are no longer referenced.
