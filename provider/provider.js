const axios = require('axios');
const m3u8 = require('m3u8-parser');
const logger = require('../logger');
const { event, track } = require('../analytics');

class Provider {
  static LIMIT = 50;
  static TYPE = 'movie';
  static TRANSPORT_URL = ''; // set HOST_NAME to this addon's manifest URL to get genre links
  static FETCH_TIMEOUT_MS = 20000;
  // Connection resets were seen intermittently in the 2026-11-29/30 diagnostics and were
  // swallowed as empty pages; they get one retry. HTTP statuses and timeouts are not retried.
  static RETRYABLE_ERROR_CODES = ['ECONNRESET', 'UND_ERR_SOCKET'];
  static FETCH_RETRY_DELAY_MS = 500;

  constructor(baseUrl, name, limit) {
    this.baseUrl = baseUrl;
    this.name = name;
    this.limit = limit || Provider.LIMIT;
    this.hosts = Provider.hostsFromUrl(baseUrl);
    // Set to { hosts: [...], headers: {...} } when the player cannot use this site's stream links directly
    // (IP-bound links, links that need a Referer): the addon then hands out proxy links and fetches the
    // media itself with these headers (lib/proxy.js). `hosts` are the CDN hostnames the proxy may contact.
    this.streamProxy = null;
  }

  // Hostnames this provider may fetch: the base URL's host without "www.".
  static hostsFromUrl(baseUrl) {
    try {
      return [new URL(baseUrl).hostname.toLowerCase().replace(/^www\./, '')];
    } catch (e) {
      return [];
    }
  }

  // URLs are logged without query string or fragment, and without credential-looking path segments
  // (XHamster's CDN links carry their signature and the client IP in the path): see lib/media-link.js.
  static redactUrl(url) {
    return require('../lib/media-link').redactUrl(url);
  }

  getName() {
    return this.name;
  }

  // Claims an id for this provider.
  // - Video ids are absolute http(s) URLs: claimed only when the URL's hostname is the
  //   provider's host (or a subdomain of it). A provider name appearing elsewhere in the
  //   URL (path, query, another host) does not count, so requests cannot make the addon
  //   fetch arbitrary hosts.
  // - Catalog ids (e.g. "xhamster.hd+") contain no "/" or ":" and are matched by name.
  activate(id) {
    if (typeof id !== 'string' || !id) {
      return false;
    }
    if (/^https?:\/\//i.test(id)) {
      try {
        const host = new URL(id).hostname.toLowerCase();
        return this.hosts.some((h) => host === h || host.endsWith('.' + h));
      } catch (e) {
        return false;
      }
    }
    if (/[\/:]/.test(id)) {
      return false;
    }
    return id.indexOf(this.getName()) !== -1;
  }

  getInitialUrl(catalogId) {
    return this.baseUrl;
  }

  static create() {
    return new Provider('', 'default');
  }

  async fetchHtml(url) {
    const shownUrl = Provider.redactUrl(url);
    console.info('fetching url', shownUrl);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(Provider.FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
          console.warn(JSON.stringify({
            level: 'warn',
            provider: this.getName(),
            url: shownUrl,
            status: response.status,
            message: 'non-OK response',
          }));
        }
        return await response.text();
      } catch (error) {
        const code = error.cause && error.cause.code;
        const willRetry = attempt < 2 && Provider.RETRYABLE_ERROR_CODES.includes(code);
        console.error(JSON.stringify({
          level: 'error',
          provider: this.getName(),
          url: shownUrl,
          attempt,
          message: error.message,
          code,
          willRetry,
        }));
        if (!willRetry) {
          return '';
        }
        await new Promise((resolve) => setTimeout(resolve, Provider.FETCH_RETRY_DELAY_MS));
      }
    }
    return '';
  }

  page(skip) {
    if (skip) {
      const page = Math.ceil((skip || 0) / this.limit);
      if (page === 0) {
        return '';
      }
      return `${page}`;
    }
    return '';
  }

  handleSearch({ extra: { search: keyword } }) {
    return `/search/${keyword}/`;
  }

  handleGenre({ extra: { genre } }) {
    return '?genre=' + genre;
  }

  handlePagination(url, { extra: { skip } }) {
    return `?skip=${skip}`;
  }

  getCatalogMetas(html) {
    return [];
  }

  getAnalyticEvent(event, id) {
    if (id) {
      return `${event}-${id}`;
    }
    return `${event}-${this.getName()}`;
  }

  async handleCatalog(args) {
    if (args.type === Provider.TYPE && this.activate(args.id)) {
      this.track(this.getAnalyticEvent(event.CATALOG, args.id), args);
      logger.info({ args }, 'handleCatalog');
      let url = this.getInitialUrl(args.id);
      if (args.extra) {
        if (args.extra.search) {
          url = this.handleSearch(args);
        }
        if (args.extra.genre) {
          url = this.handleGenre(args);
        }
      }

      if (args.extra && args.extra.skip) {
        url += this.handlePagination(url, args);
      }

      const html = await this.fetchHtml(url).catch(e => '');
      const metas = this.getCatalogMetas(html);
      logger.debug({ metasSize: metas.length }, 'catalog');
      return Promise.resolve({ metas });
    } else {
      return Promise.resolve({ metas: [] });
    }
  }

  async handleMeta(args) {
    if (args.type === Provider.TYPE && this.activate(args.id)) {
      this.track(this.getAnalyticEvent(event.METADATA), args);
      return this.getMetadata(args)
        .then(meta => {
          return { meta };
        });
    }

    return Promise.resolve({ meta: {} });
  }

  async getMetadata(args) {
    logger.info({ args }, 'getMetadata');
    const { id } = args;
    return this.fetchHtml(id)
      .then(html => this.parseVideoPage({ id, html }));
  }

  async handleStream(args) {
    const { id } = args;
    if (args.type === Provider.TYPE && this.activate(id)) {
      this.track(this.getAnalyticEvent(event.STREAM), args);
      logger.info({ args }, 'handleStream');
      return this.processStreams(args);
    }
    return Promise.resolve({ streams: [] });
  }

  async processStreams({ id }) {
    return this.fetchHtml(id)
      .then(html => this.parseVideoPage({ id, html }))
      .then(meta => this.getStreams(meta));
  }

  getStreams(meta) {
    return this.fetchHtml(meta.videoPageUrl)
      .then(content => this.parseM3u8(content))
      .then(streams => streams.map(stream => this.transformStream(meta.videoPageUrl, stream)))
      .then(streams => {
        return { streams };
      });
  }

  // Variant URIs in an HLS master playlist are usually relative to the playlist's own URL.
  // Resolve them per the HLS/URL rules; absolute URIs are left untouched.
  transformStream(url, stream) {
    if (!stream || typeof stream.url !== 'string' || /^https?:\/\//i.test(stream.url)) {
      return stream;
    }
    try {
      return { ...stream, url: new URL(stream.url, url).toString() };
    } catch (e) {
      return stream;
    }
  }

  parseM3u8(content) {
    const streams = [];
    const parser = new m3u8.Parser();
    parser.push(content);
    parser.end();
    try {
      parser.manifest.playlists.forEach(playlist => {
        streams.push({
          resolution: playlist.attributes.RESOLUTION.height + 'p',
          uri: playlist.uri,
        });
      });
      streams.sort((a, b) => parseInt(b.resolution.split('p')[0]) - parseInt(a.resolution.split('p')[0]));
      logger.debug({ streams }, 'streams', streams.length);
      return streams.map((stream) => {
        return {
          type: 'movie',
          url: stream.uri,
          name: stream.resolution,
        };
      });
    } catch (e) {
      console.error('parseM3u8 error', e);
      return streams;
    }
  }

  parseVideoPage(args) {
    return {};
  }

  track(a1, a2) {
    // track(a1, a2)
  }
}

module.exports = Provider;