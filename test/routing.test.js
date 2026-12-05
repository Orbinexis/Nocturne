'use strict';

const { test } = require('node:test');
const assert = require('node:assert').strict;

const { loadProvider } = require('../provider');
const { catalogs, catalogNames } = require('../catalog');

test('every registered catalog id is claimed by a provider whose name it contains', () => {
  for (const catalog of catalogs) {
    const provider = loadProvider(catalog.id);
    assert.notEqual(provider.getName(), 'default', `${catalog.id} fell through to the default provider`);
    assert.ok(catalog.id.includes(provider.getName()), `${catalog.id} -> ${provider.getName()}`);
  }
});

test('every name in catalogNames has at least one catalog', () => {
  const claimed = new Set(catalogs.map((c) => loadProvider(c.id).getName()));
  for (const name of catalogNames) {
    assert.ok(claimed.has(name), `${name} is registered but has no catalog`);
  }
});

test('video URLs are routed by hostname', () => {
  const cases = {
    'https://www.eporner.com/video-abc/some-title/': 'eporner',
    'https://xhamster.com/videos/some-title-xh123': 'xhamster',
    'https://de.xhamster.com/videos/some-title-xh123': 'xhamster',
    'https://www.xvideos.com/video.abc123/some_title': 'xvideos',
    'https://spankbang.com/abc/video/some-title': 'spankbang',
    'https://porntrex.com/video/123/some-title': 'porntrex',
    'https://www.sxyprn.com/post/abc.html': 'sxyprn',
  };
  for (const [id, expected] of Object.entries(cases)) {
    assert.equal(loadProvider(id).getName(), expected, id);
  }
});

test('ids on other hosts are not claimed, even when a provider name appears in them', () => {
  const rejected = [
    'https://evil.example/?next=xhamster',
    'https://evil.example/xhamster.com/videos/x',
    'https://xhamster.com.evil.example/videos/x',
    'http://169.254.169.254/latest/meta-data/xhamster',
    'file:///etc/passwd/xhamster',
    'ftp://xhamster.com/videos/x',
    'tt0111161',
    '',
    undefined,
    null,
    42,
  ];
  for (const id of rejected) {
    assert.equal(loadProvider(id).getName(), 'default', String(id));
  }
});
