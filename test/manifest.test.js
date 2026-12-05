'use strict';

// Phase Three: static checks of the manifest against the Stremio addon protocol.
// Requiring ../addon builds the addon with the SDK's addonBuilder, which validates the
// manifest and throws if it is invalid, so a successful require is itself a check.

const { test } = require('node:test');
const assert = require('node:assert').strict;

const packageInfo = require('../package.json');
const addonInterface = require('../addon');

const { manifest } = addonInterface;
const SUPPORTED_EXTRAS = ['search', 'genre', 'skip'];

test('the SDK accepted the manifest', () => {
  assert.ok(manifest, 'addon interface has no manifest');
});

test('id, name, description and version are present; version follows package.json', () => {
  for (const field of ['id', 'name', 'description', 'version']) {
    assert.equal(typeof manifest[field], 'string', `${field} is not a string`);
    assert.ok(manifest[field].length > 0, `${field} is empty`);
  }
  assert.equal(manifest.version, packageInfo.version);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});

test('resources and types are declared', () => {
  assert.deepEqual([...manifest.resources].sort(), ['catalog', 'meta', 'stream']);
  assert.deepEqual(manifest.types, ['movie']);
});

test('the addon is flagged as adult content', () => {
  assert.equal(manifest.behaviorHints && manifest.behaviorHints.adult, true);
});

test('catalog ids are unique and every catalog is a movie catalog with a name', () => {
  assert.ok(manifest.catalogs.length > 0, 'no catalogs');
  const ids = manifest.catalogs.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, `duplicate catalog ids: ${ids.join(', ')}`);
  for (const c of manifest.catalogs) {
    assert.equal(c.type, 'movie', `${c.id}: type`);
    assert.equal(typeof c.name, 'string', `${c.id}: name`);
    assert.ok(c.name.length > 0, `${c.id}: empty name`);
  }
});

test('catalogs only use the extras the handlers implement (search, genre, skip)', () => {
  for (const c of manifest.catalogs) {
    for (const extra of c.extra || []) {
      assert.ok(SUPPORTED_EXTRAS.includes(extra.name), `${c.id}: unsupported extra "${extra.name}"`);
    }
  }
});

test('genre extras list their options as non-empty strings', () => {
  for (const c of manifest.catalogs) {
    for (const extra of (c.extra || []).filter((e) => e.name === 'genre')) {
      assert.ok(Array.isArray(extra.options) && extra.options.length > 0, `${c.id}: genre without options`);
      for (const option of extra.options) {
        assert.equal(typeof option, 'string');
        assert.ok(option.length > 0, `${c.id}: empty genre option`);
      }
    }
  }
});
