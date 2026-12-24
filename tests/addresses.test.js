'use strict';
// T-23: every address that cannot be restored is skipped with a reason that is true of it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bootManager } = require('./helpers/page.js');
const LSR = require('../extension/lib/lsr.js');

const REASONS = {
  'about:support': 'Firefox does not let extensions open about: pages',
  'file:///etc/hosts': 'Firefox does not let extensions open file: pages',
  'data:text/html,hi': 'Firefox does not let extensions open data: addresses',
  'javascript:alert(1)': 'Firefox does not let extensions open javascript: addresses',
  'chrome://browser/content/browser.xhtml': 'Firefox does not let extensions open chrome: addresses',
  // Firefox does not refuse these, so the reason must not say that it does.
  'view-source:https://a.example/': 'Tab Nap does not restore view-source: addresses',
  'mailto:a@a.example': 'Tab Nap does not restore mailto: addresses',
  'http:one.example': 'not a valid address',
  'https:/a.example': 'not a valid address',
  'localhost:8080/x': 'address has no scheme',
  'a.example:8080': 'address has no scheme',
  'a.example/page': 'address has no scheme'
};
/** Web addresses in form, which only Firefox's refusal shows to be broken. */
const BROKEN = ['http://', 'https://[bad', 'http://exa mple.com/', 'https://a.example:99999/'];

test('the address check gives each kind its own reason', () => {
  for (const [url, reason] of Object.entries(REASONS)) assert.deepEqual(LSR.prepareUrl(url), { ok: false, reason }, url);
});

test('manager: everything else is restored, and each skipped address is listed under its reason', async () => {
  const p = bootManager();
  const bad = [...BROKEN, ...Object.keys(REASONS)];
  const tab = (url) => ({ index: 1, entries: [{ url, title: url }] });
  const session = {
    windows: [
      // A broken address first: it is the one chosen to load, so the next one has to take over.
      { selected: 1, tabs: [BROKEN[1], 'https://ok.example/1', ...bad.filter((u) => u !== BROKEN[1]), 'https://ok.example/2'].map(tab) },
      { selected: 1, tabs: bad.map(tab) },
      { selected: 1, tabs: ['https://ok.example/3'].map(tab) }
    ]
  };
  const ev = new p.w.Event('drop', { bubbles: true, cancelable: true });
  ev.dataTransfer = { files: [new p.w.File([JSON.stringify(session)], 'bad.json')] };
  p.w.dispatchEvent(ev);
  await p.wait(200);
  p.$('#sel-all').click();
  p.$('input[name="loadMode"][value="first"]').click();
  p.$('#skip-open').click(); // off, so that the same address in two windows is judged each time
  p.$('#restore').click();
  await p.wait(300);

  const opened = [...p.ff.wins.values()].map((w) => w.tabs.map((t) => t.url));
  assert.deepEqual(opened, [['https://ok.example/1', 'https://ok.example/2'], ['https://ok.example/3']]);
  const listed = {};
  for (const li of p.$$('#skipped-reasons > li')) {
    const reason = li.firstChild.textContent.replace(/^\d+ × /, '');
    listed[reason] = [...li.querySelectorAll('li')].map((x) => x.textContent).sort();
  }
  const want = {};
  for (const url of BROKEN) (want['not a valid address'] ||= []).push(url, url);
  for (const [url, reason] of Object.entries(REASONS)) (want[reason] ||= []).push(url, url);
  for (const list of Object.values(want)) list.sort();
  assert.deepEqual(listed, want);
});

test('manager: a very long list under one reason is cut short, and the box still has them all', async () => {
  const p = bootManager();
  const tabs = Array.from({ length: 250 }, (_, i) => ({ url: `about:config?${i}` }));
  const ev = new p.w.Event('drop', { bubbles: true, cancelable: true });
  ev.dataTransfer = { files: [new p.w.File([JSON.stringify({ windows: [{ tabs }] })], 'many.json')] };
  p.w.dispatchEvent(ev);
  await p.wait(200);
  p.$('#sel-all').click();
  p.$('#restore').click();
  await p.wait(300);
  const items = p.$$('#skipped-reasons li li');
  assert.equal(items.length, 101);
  assert.equal(items[100].textContent, 'and 150 more, all in the box below');
  assert.equal(p.$('#skipped-text').value.split('\n').length, 250);
});
