// MissAV is intentionally not registered: its domain (missav.com) now serves a legal seizure
// notice instead of the site (checked 2026-11-29). catalog/missav.json and provider/missav.js
// are kept so the decision can be revisited; see the Phase Two report.
const shuffle = require('fisher-yates');
const porntrexCatalogs = require('./porntrex');
const { spankbangCatalogs } = require('./spankbang');
const xhamsterCatalogs = require('./xhamster');
const { catalogs: epornerCatalogs } = require('./eporner');
const xvideosCatalog = require('./xvideos.json');
const { catalogs: sxyprnCatalogs } = require('./sxyprn');

function randomize(catalogs) {
  const arr = catalogs.map((_e, i) => i);
  return shuffle(arr).map(i => catalogs[i]);
}

const catalogNames = [
  'spankbang',
  'xhamster',
  'eporner',
  'porntrex',
  'xvideos',
  'sxyprn'
];

const catalogs = [
  ...epornerCatalogs,
  ...xhamsterCatalogs,
  ...porntrexCatalogs,
  ...spankbangCatalogs,
  xvideosCatalog,
  ...sxyprnCatalogs
];

const addonEnabled = (id) => {
  return getActiveProvider(id) !== null;
}

const getActiveProvider = (id) => {
  for (const name of catalogNames) {
    if (id.includes(name)) {
      return name;
    }
  }
  return null;
}

module.exports = {
  catalogs,
  catalogNames,
  addonEnabled,
  getActiveProvider
};