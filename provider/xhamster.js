const { load } = require('cheerio');
const logger = require('../logger');
const { meta } = require('../model');
const Provider = require('./provider');
const { describeLink } = require('../lib/media-link');

const pathMappings = {
  'Best (Daily)': '/best/daily',
  'Best (Weekly)': '/best/weekly',
  'Best (Monthly)': '/best/monthly',
};

class XhamsterProvider extends Provider {

  constructor() {
    super('https://xhamster.com', 'xhamster', 45);
    // The MP4 links on xhmediacdn.com answer HTTP 403 unless the request carries a Referer from the site
    // ("referer=force,.xhcdn.com,.xhamster.com" in the link path) and are also bound to the requesting IP
    // ("data=<ip>-dvp"). Stremio and Nuvio players are not guaranteed to send that header, so the addon
    // fetches the media itself and relays it (lib/proxy.js). Only the Referer is added: no cookies, no
    // other forged headers.
    this.streamProxy = {
      hosts: ['xhmediacdn.com', 'xhcdn.com'],
      headers: { Referer: 'https://xhamster.com/' },
    };
  }

  static create() {
    return new XhamsterProvider();
  }


  getInitialUrl(catalogId) {
    let url = this.baseUrl;
    if (catalogId.includes('4k')) {
      url += '/4k';
    }
    return url + '/newest';
  }

  handleSearch({ extra: { search: keyword } }) {
    return `${this.baseUrl}/search/${keyword}/`;
  }

  handleGenre({ id, extra: { genre } }) {
    let path = '';
    if (id.includes('4k')) {
      path += '/4k';
    }
    path += pathMappings[genre];
    return this.baseUrl + path;
  }

  handlePagination(url, { extra: { skip } }) {
    const prefix = url.endsWith('/') ? '' : '/';
    return `${prefix}${this.page(skip)}/`;
  }

  getCatalogMetas(html) {
    const metadataList = [];

    // Load the HTML content using cheerio
    const $ = load(html);

    $('div.thumb-list__item')
      .each((_, element) => {
        const $e = $(element);
        const $a = $e.children('a');
        const $img = $a.children('img').first();
        const poster = $img.attr('src');
        const videoPageUrl = $a.first().attr('href');
        // Some thumbs have no alt text; fall back to the link title, then to the URL slug.
        const title = $img.attr('alt') || $a.attr('title') || this.titleFromUrl(videoPageUrl);

        if (videoPageUrl) {
          metadataList.push(new meta.MetaPreview(videoPageUrl, 'movie', title, poster, {
            videoPageUrl,
          }));
        }
      });

    return metadataList;
  }

  async getMetadata(args) {
    logger.debug({ args }, 'getMetadata');
    const { id } = args;
    return this.fetchHtml(id)
      .then(html => this.parseVideoPage({ id, html }));
  }

  // Returns the JSON text of the object assigned to window.initials, or null.
  // A balanced-brace scan replaces the earlier greedy regex, whose result made JSON.parse fail
  // with "Unexpected non-whitespace character after JSON" on current pages (2026-11-29
  // diagnostic; covered by test/xhamster.test.js).
  extractInitials(html) {
    const source = html || '';
    const m = /window\.initials\s*=\s*\{/.exec(source);
    if (!m) {
      return null;
    }
    const start = m.index + m[0].length - 1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < source.length; i++) {
      const c = source[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
      } else if (c === '"') {
        inString = true;
      } else if (c === '{') {
        depth++;
      } else if (c === '}') {
        depth--;
        if (depth === 0) {
          return source.slice(start, i + 1);
        }
      }
    }
    return null;
  }

  parseVideoPage({ id, html }) {
    const raw = this.extractInitials(html);
    if (!raw) {
      throw new Error('xhamster: window.initials not found in the video page (layout changed, or a bot-challenge page was served)');
    }

    const json = JSON.parse(raw);
    // May be empty (for example premium videos): the page still gets its metadata and
    // getStreams reports why there is nothing to play. The encoded player sources are
    // deliberately not decoded.
    const mp4Sources = this.extractMp4Sources(json);

    const entity = json.videoEntity || {};
    const model = json.videoModel || {};
    // Shorts (/shorts/...) use a different page model without videoEntity/videoModel
    // (diagnostic 2026-12-01). Until that model is understood they get a title from the URL and
    // no streams, instead of failing the whole meta request with "Failed to load".
    const name = entity.title || model.title || (/\/shorts\//.test(id) ? this.titleFromUrl(id) : undefined);
    if (!name) {
      throw new Error('xhamster: no video title in window.initials (videoEntity.title / videoModel.title)');
    }

    return new meta.MetaResponse(
      id,
      Provider.TYPE,
      name,
      {
        extra: { mp4Sources },
        description: model.description || model.title,
        poster: model.thumbURL,
        background: model.thumbURL,
        genres: this.extractGenres(json),
      },
    );
  }

  // Plain MP4 links from the page's own download dropdown, highest quality first.
  // xplayerSettings.sources.* only holds hex-encoded values that the site's player script
  // decodes in the browser (seen in the 2026-11-30 diagnostic), so they are not used here.
  extractMp4Sources(json) {
    const dropdown = json && json.downloadDropdownComponent;
    const mp4 = dropdown && dropdown.sources && dropdown.sources.mp4;
    if (!mp4 || typeof mp4 !== 'object') {
      return [];
    }
    return Object.entries(mp4)
      .filter(([, url]) => typeof url === 'string' && /^https:\/\//i.test(url))
      .map(([quality, url]) => ({ quality, url, height: parseInt(quality, 10) || 0 }))
      .sort((a, b) => b.height - a.height)
      .map(({ quality, url }) => ({ quality, url }));
  }

  async getStreams(meta) {
    const sources = (meta.extra && meta.extra.mp4Sources) || [];
    if (!sources.length) {
      console.warn(JSON.stringify({
        level: 'warn',
        stage: 'extract',
        provider: this.getName(),
        id: Provider.redactUrl(meta.id),
        message: 'no plain MP4 sources on this page (premium or encoded-only video); nothing to play',
      }));
    } else {
      // What the links say about their own access rules (expiry, connection limit, IP binding, Referer
      // rule). No signature, no IP.
      console.info(JSON.stringify({
        level: 'info',
        stage: 'extract',
        provider: this.getName(),
        id: Provider.redactUrl(meta.id),
        qualities: sources.map((s) => s.quality),
        rules: describeLink(sources[0].url),
      }));
    }
    return {
      streams: sources.map(({ quality, url }) => ({ type: Provider.TYPE, url, name: quality })),
    };
  }

  // Category/tag names for the meta page. The tag list now lives in videoTagsComponent.tags
  // (it was videoTagsListProps.tags); channels and performers are listed there too and are
  // left out so they do not show up as genres.
  extractGenres(json) {
    const tags = (json.videoTagsComponent && json.videoTagsComponent.tags)
      || (json.videoTagsListProps && json.videoTagsListProps.tags)
      || [];
    const names = tags
      .filter((t) => t && t.name && !t.isChannel && !t.isPornstar && !t.isCeleb && !t.isCreator && !t.isUser && !t.isBrand)
      .map((t) => t.name);
    return [...new Set(names)].slice(0, 20);
  }

  // "long-drive-gets-me-horny-xhOml1M" -> "long drive gets me horny"
  titleFromUrl(url) {
    if (!url) {
      return undefined;
    }
    try {
      const slug = new URL(url, this.baseUrl).pathname.split('/').filter(Boolean).pop() || '';
      const title = slug.replace(/-xh[0-9A-Za-z]{4,}$/, '').replace(/-/g, ' ').trim();
      return title || undefined;
    } catch (e) {
      return undefined;
    }
  }
}

module.exports = XhamsterProvider.create;