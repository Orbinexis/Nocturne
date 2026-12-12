# Nocturne: Personal Media Catalogue

A personal addon for Stremio and Nuvio that lists catalogs from publicly accessible video websites
and hands the player their direct stream URLs. It is intended for private, personal use.

Derived from the open-source "onlyporn" addon; see [NOTICE.md](NOTICE.md) for attribution, the
licence situation and what was changed. Licensed under the MIT licence for the original work in this
repository ([LICENSE](LICENSE)).

## Provider status

Verified locally (the PC and the phone on the same network), with Stremio Desktop and Nuvio (Windows and
iPhone). "Works" means the catalog loads, a video's page loads and streams appear and start; it is not a
promise for other networks or clients.

| Provider | Status |
|---|---|
| Eporner | Works (Stremio Desktop, Nuvio on Windows). |
| XVideos | Works (Stremio Desktop, Nuvio on Windows). |
| Porntrex | Works in Nuvio on iPhone through the stream proxy (checked 2026-12-06 and 2026-12-11). Stremio Desktop and Nuvio on Windows played the direct links before the proxy existed (2026-12-02); they have not been re-checked through it. On the iPhone the direct links failed, most likely because they are tied to the requesting IP. |
| XHamster | Works in Nuvio on iPhone (checked 2026-12-12); not yet verified in Stremio Desktop or Nuvio on Windows. A video lists its MP4 download links (several qualities), or the one MP4 from the page's video element when it has none; both go through the stream proxy, because the CDN wants a `Referer` from the site and ties the link to an IP. It also lists the page's HLS playlist as `HLS (auto)`, handed out directly (it needs no `Referer`): that is the stream that played on the iPhone, with a quality picker. Of the MP4 streams, only the download-link ones have been played on the iPhone so far (2026-12-06). |
| SpankBang, Sxyprn | Registered, but the sites answered with a bot-challenge page on the test network, so they return empty catalogs. Their parsers have not been tested against live pages. Nothing here tries to get past a challenge. |
| MissAV | "missav.com" domain not working need to be replaced with "missav.ws". |

## Requirements

- Node.js 18 or newer (developed and tested on Node 26)
- Yarn 1.x

## Run it

```bash
yarn install --frozen-lockfile
cp .env.example .env      # optional; every variable has a default
yarn start
```

Then install `http://<address>:49581/manifest.json` in Stremio or Nuvio (the startup message shows the
local address). On an iPhone, iOS asks for the **Local Network** permission the first time the app
talks to a PC on your network; allow it for the app.

## Configuration

Set in `.env` or the environment (see `.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `49581` | Port to listen on. Hosting platforms set this themselves. |
| `HOST` | `0.0.0.0` | Interface. Use `127.0.0.1` to accept connections from this computer only. |
| `ACCESS_TOKEN` | unset | Private access, see below. |
| `PROXY_STREAMS` | `true` | Serve Porntrex and XHamster video through the addon, see "Stream proxy". `false` hands out the sites' direct links. |
| `HOST_NAME` | unset | The addon's own full manifest URL; only used for genre links in Eporner metadata (none are shown without it). |
| `LOG_ENABLED`, `LOG_LEVEL` | `false`, `info` | Structured pino logging. Errors and warnings always reach the console. |
| `WRITE_KEY` | unset | Leave unset: analytics (client IP and request details) is off unless this is set. |

### Private access

Set `ACCESS_TOKEN` to at least 24 characters from `A-Z a-z 0-9 - _` and the whole addon is served only
under `/<ACCESS_TOKEN>/` (install `http://<address>:49581/<ACCESS_TOKEN>/manifest.json`). Everything else
except `/health` answers 404, and the token is never printed to the log. Generate one with:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

The token is part of the URL you install, and Stremio and Nuvio store that URL (probably synced with
your account), so treat it like a password. To rotate it, change the variable and reinstall.

### Stream proxy

Some sites' video links cannot simply be handed to the player: XHamster's CDN answers HTTP 403 without a
`Referer` from the site (the rule is written into the link: `referer=force,...`) and ties the link to the IP
that asked for it, and Porntrex's links failed on an iPhone while playing on the PC that fetched them. A
player is not guaranteed to send custom headers: Stremio's `behaviorHints.proxyHeaders` is part of its
protocol, but support in other players such as Nuvio is unverified. So for these providers the addon
returns a link on its own address and relays the video itself (`lib/proxy.js`), from its own IP, adding only
the fixed headers the provider declares (XHamster: `Referer`). No cookies are sent or stored, nothing from
the player except `Range` is forwarded, only links the addon signed itself are served (not an open proxy),
and logs show links with every credential-looking path segment masked. An expired link is answered `410`.

HLS playlists are never proxied: the proxy relays one file, but the segment links inside a playlist are
relative to the playlist's own address, which a proxy link cannot serve. A provider hands a playlist out
directly instead (XHamster's playlist needs no `Referer`).

Cost: the video passes through the machine running the addon. At home that is fine. On a hosted free tier
it uses the host's outbound bandwidth, which free plans may limit; set `PROXY_STREAMS=false` there. XHamster's
MP4 links are then refused (see above); its HLS stream does not depend on the proxy, but it has not been
tried away from the PC's own network.

## Endpoints

- `GET /manifest.json`, `/catalog/...`, `/meta/...`, `/stream/...`: the addon protocol
- `GET /health`: `{status, name, version, uptimeSeconds}`, no secrets

## Tests

```bash
yarn test:offline
```

Runs the whole offline suite (no network): manifest and protocol checks, per-provider parsing against
saved real pages, handler behaviour for every kind of site failure (HTTP errors, malformed pages,
bot-challenge pages, timeouts), private access, and the real HTTP server end to end.

Live checks against the real sites are separate scripts in `scripts/`; start the addon first, then:

```bash
node scripts/smoke.js              # catalog, meta and stream for each provider through the running addon
node scripts/stream-url.js eporner # prints one stream URL to try from another device or network
```

## Known limits

- Stream links often embed the requesting IP or a token that expires. Playing them from a different
  network than the one that fetched them has not been verified for any provider. A hosted copy
  (for example on Render) has not been tried.
- Providers can change their pages at any time; the saved-page tests catch regressions in the parsers
  but not changes on the sites.
- Only plain requests are made: no browser impersonation, no CAPTCHA or challenge solving, no cookies.
  The one header the addon adds is XHamster's `Referer`, in the stream proxy.
