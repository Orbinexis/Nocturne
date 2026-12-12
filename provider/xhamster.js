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

// Plain-text scanning of tags (see XhamsterProvider.linksInTags).
const URL_TOKEN = /https?:\/\/[^\s"'<>\\]+/gi;
const ATTRIBUTE = /([^\s=<>"'/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
const decodeAttribute = (text) => text
  .replace(/\\\//g, '/')
  .replace(/&quot;|&#34;/g, '"')
  .replace(/&amp;/g, '&');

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
    // The page text without window.initials, whose banner HTML holds other videos' markup.
    const outside = html.replace(raw, ' ');
    // The download dropdown lists the plain MP4 links (several qualities). Many videos have none, but
    // their page still carries one plain MP4 in its <video> tag, which is used instead. The page's HLS
    // playlist (all qualities, adaptive) is offered in addition. Both may be missing: the page then gets
    // its metadata and getStreams reports why there is nothing to play. The encoded player sources are
    // not used.
    let mp4Sources = this.extractMp4Sources(json);
    let mp4Origin = 'download dropdown';
    if (!mp4Sources.length) {
      const fromVideoTag = this.extractVideoTagMp4(outside);
      if (fromVideoTag) {
        mp4Sources = [fromVideoTag];
        mp4Origin = 'video tag';
      }
    }
    const hlsUrl = this.extractHlsPlaylist(outside);
    // When nothing is playable: what the page does contain (counts only), so the log shows why.
    const pageHints = mp4Sources.length || hlsUrl ? undefined : {
      videoTags: (outside.match(/<video\b/gi) || []).length,
      sourceTags: (outside.match(/<source\b/gi) || []).length,
      playlistLinks: (outside.match(/\.m3u8/gi) || []).length,
    };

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
        extra: { mp4Sources, mp4Origin, hlsUrl, pageHints },
        description: model.description || model.title,
        poster: model.thumbURL,
        background: model.thumbURL,
        genres: this.extractGenres(json),
      },
    );
  }

  // Plain MP4 links from the page's own download dropdown, highest quality first.
  // xplayerSettings.sources.* holds values encoded for the site's own player script, so they are
  // not used here.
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

  // URLs found in the attributes of the HTML tags in `text` that match `tagPattern`, in page order. The
  // page text is scanned, not its DOM: on real pages a DOM query (cheerio) did not find the <video> tag
  // that this scan finds (server log 2026-12-12; why is not established, a <noscript> block or similar is
  // likely), and the live inspections of 24 pages were made with this kind of scan.
  linksInTags(text, tagPattern, keepTag = () => true) {
    const links = [];
    for (const tag of String(text || '').matchAll(tagPattern)) {
      if (!keepTag(tag[0])) {
        continue;
      }
      for (const attribute of tag[0].matchAll(ATTRIBUTE)) {
        const value = decodeAttribute(attribute[2] ?? attribute[3] ?? attribute[4] ?? '');
        links.push(...(value.match(URL_TOKEN) || []));
      }
    }
    return links;
  }

  // The page's own <video> element carries one plain MP4: the whole video at a single quality (checked
  // 2026-12-12: on pages without download links the file size matches the duration). Only used when
  // the download dropdown has no links. Takes the page text without window.initials.
  extractVideoTagMp4(text) {
    const url = this.linksInTags(text, /<(?:video|source)\b[^>]*>/gi)
      .find((link) => this.isVideoCdnLink(link, /\.mp4(?:\/|$)/i));
    if (!url) {
      return undefined;
    }
    const fileName = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
    const height = /(\d{3,4})p/i.exec(fileName);
    return { quality: height ? `${height[1]}p` : 'MP4', url };
  }

  // The HLS master playlist the page preloads in its <head>: all qualities (up to 1080p or 2160p), no
  // encryption, no Referer needed (checked 2026-12-12). Takes the page text without window.initials.
  extractHlsPlaylist(text) {
    return this.linksInTags(text, /<link\b[^>]*>/gi, (tag) => /\brel\s*=\s*["']?preload/i.test(tag))
      .find((link) => this.isVideoCdnLink(link, /\.m3u8(?:\/|$)/i));
  }

  // Only https links on the hosts the stream proxy is limited to whose path matches `fileType` count; the
  // short trailer clips elsewhere on the page (thumb-* hosts) never do.
  isVideoCdnLink(value, fileType) {
    let url;
    try {
      url = new URL(value);
    } catch (e) {
      return false;
    }
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:'
      && fileType.test(url.pathname)
      && !host.startsWith('thumb')
      && this.streamProxy.hosts.some((h) => host === h || host.endsWith(`.${h}`));
  }

  async getStreams(meta) {
    const extra = meta.extra || {};
    const sources = extra.mp4Sources || [];
    const streams = sources.map(({ quality, url }) => ({ type: Provider.TYPE, url, name: quality }));
    // The HLS playlist is handed out directly, never through the stream proxy: it needs no Referer, and
    // the proxy relays one file while a playlist's segment links are relative to its own URL.
    if (extra.hlsUrl) {
      streams.push({ type: Provider.TYPE, url: extra.hlsUrl, name: 'HLS (auto)' });
    }
    if (!streams.length) {
      console.warn(JSON.stringify({
        level: 'warn',
        stage: 'extract',
        provider: this.getName(),
        id: Provider.redactUrl(meta.id),
        message: 'no plain MP4 sources on this page (no download links, no video-tag MP4, no HLS playlist); nothing to play',
        pageHints: extra.pageHints,
      }));
    } else {
      // What the links say about their own access rules (expiry, connection limit, IP binding, Referer
      // rule). No signature, no IP.
      console.info(JSON.stringify({
        level: 'info',
        stage: 'extract',
        provider: this.getName(),
        id: Provider.redactUrl(meta.id),
        origin: sources.length ? (extra.mp4Origin || 'download dropdown') : 'hls only',
        qualities: sources.map((s) => s.quality),
        hls: Boolean(extra.hlsUrl),
        rules: sources.length ? describeLink(sources[0].url) : undefined,
      }));
    }
    return { streams };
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