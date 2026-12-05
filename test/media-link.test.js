'use strict';

const { test } = require('node:test');
const assert = require('node:assert').strict;

const { redactUrl, describeLink } = require('../lib/media-link');
const Provider = require('../provider/provider');

const XH_LINK = 'https://video5.xhmediacdn.com/key=SECRETKEY,end=1796212800,limit=3/data=1.2.3.4-dvp/referer=force,.xhcdn.com,.xhamster.com/speed=0/031/763/772/720p.h264.mp4';
const PORNTREX_LINK = 'https://www.porntrex.com/get_file/15/43065a76f05f945fa2de1e1dc7624b9c306eecc02d/3094000/3094380/3094380_720p.mp4/';

test('redactUrl drops the query string, the fragment and every credential-looking path segment', () => {
  assert.equal(
    redactUrl(XH_LINK),
    'https://video5.xhmediacdn.com/<token>/<token>/<token>/<token>/031/763/772/720p.h264.mp4'
  );
  const shown = redactUrl(XH_LINK);
  assert.ok(!/SECRETKEY|1\.2\.3\.4/.test(shown), shown);
  assert.equal(redactUrl('https://cdn.example.com/a/b.m3u8?hash=SECRET&ip=1.2.3.4#frag'), 'https://cdn.example.com/a/b.m3u8');
  assert.equal(redactUrl(PORNTREX_LINK), PORNTREX_LINK, 'a link without "=" segments is left alone');
  assert.equal(redactUrl('not a url?token=SECRET'), 'not a url');
});

test('Provider.redactUrl is the same function, so provider logs are protected too', () => {
  assert.equal(Provider.redactUrl(XH_LINK), redactUrl(XH_LINK));
  assert.ok(!/SECRETKEY|1\.2\.3\.4/.test(Provider.redactUrl(XH_LINK)));
});

test('describeLink reads the access rules out of an XHamster-style link without exposing secrets', () => {
  const now = Date.UTC(2026, 11, 2, 0, 0, 0);
  const rules = describeLink(XH_LINK, now);
  assert.deepEqual(rules, {
    expiresAt: '2026-12-02T12:00:00.000Z',
    expired: false,
    secondsLeft: 43200,
    concurrentLimit: 3,
    ipBound: true,
    refererRule: true,
  });
  assert.ok(!JSON.stringify(rules).includes('SECRETKEY'));
  assert.ok(!JSON.stringify(rules).includes('1.2.3.4'));
});

test('describeLink notices an expired link', () => {
  const rules = describeLink(XH_LINK, Date.UTC(2026, 11, 3, 0, 0, 0));
  assert.equal(rules.expired, true);
  assert.equal(rules.secondsLeft, -43200);
});

test('describeLink recognises an IPv6 binding and a link without any rules', () => {
  assert.equal(describeLink('https://c.example/key=a,end=9999999999/data=2001:db8::1-dvp/x.mp4').ipBound, true);
  assert.deepEqual(describeLink(PORNTREX_LINK, 0), {
    expiresAt: null,
    expired: null,
    secondsLeft: null,
    concurrentLimit: null,
    ipBound: false,
    refererRule: false,
  });
  assert.deepEqual(describeLink('not a url'), {});
});
