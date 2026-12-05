'use strict';

// Phase Three: every catalog entry built from a saved live listing page must be a valid
// Stremio Meta Preview Object (id, type, name; poster as a string when present) with an id
// the owning provider will accept back in a meta/stream request.

const { test } = require('node:test');
const assert = require('node:assert').strict;
const fs = require('node:fs');
const path = require('node:path');

const providers = {
  eporner: require('../provider/eporner'),
  xhamster: require('../provider/xhamster'),
  xvideos: require('../provider/xvideos'),
  porntrex: require('../provider/porntrex'),
};

for (const [name, create] of Object.entries(providers)) {
  test(`${name}: catalog entries are valid Meta Preview Objects`, () => {
    const provider = create();
    const html = fs.readFileSync(path.join(__dirname, 'fixtures', name, 'listing.html'), 'utf8');
    const metas = provider.getCatalogMetas(html);
    assert.ok(metas.length > 0, 'no entries parsed');

    const seen = new Set();
    for (const m of metas) {
      assert.equal(typeof m.id, 'string', 'id');
      assert.ok(m.id.length > 0, 'empty id');
      assert.equal(m.type, 'movie', `${m.id}: type`);
      assert.equal(typeof m.name, 'string', `${m.id}: name`);
      assert.ok(m.name.trim().length > 0, `${m.id}: empty name`);
      if (m.poster !== undefined) {
        assert.equal(typeof m.poster, 'string', `${m.id}: poster`);
      }
      assert.ok(provider.activate(m.id), `${m.id}: not claimed by its own provider`);
      assert.ok(!seen.has(m.id), `${m.id}: duplicate id within one page`);
      seen.add(m.id);
    }
  });
}
