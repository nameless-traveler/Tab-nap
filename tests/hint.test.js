'use strict';
// T-11: after a start that lost tabs, the toolbar button says so.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground } = require('./helpers/load-background.js');
const LSR = require('../extension/lib/lsr.js');
const { looksLost, HINT_MIN_TABS, HINT_SHARE } = require('../extension/lib/recover.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (i) => `https://a.example/${i}`;
/** Stored data as a last session of `n` tabs would have left it. */
const lastSession = (n, more = {}) => ({
  lsr_snapshots: [{
    schema: 1, id: 's1', time: Date.now() - 60000, source: 'auto', sig: 'x', tabCount: n,
    windows: [{ kind: 'open', label: 'Window 1', tabs: Array.from({ length: n }, (_, i) => ({ url: url(i), title: `Tab ${i}` })) }]
  }],
  ...more
});

/** Start the extension over that data, with `open` tabs in Firefox, and let the check happen. */
async function start(saved, open, more) {
  const { ff, bg } = await loadBackground({ storage: lastSession(saved, more) });
  ff.wins.set(1, { id: 1, tabs: Array.from({ length: open }, (_, i) => ({ id: 900 + i, windowId: 1, url: url(i), title: '' })) });
  await bg.checkForLostTabs();
  const button = async () => ({ badge: await ff.bg.browserAction.getBadgeText({}), title: await ff.bg.browserAction.getTitle({}) });
  return { ff, bg, button };
}

test('the thresholds: under a third, of a session worth mentioning', () => {
  assert.deepEqual([HINT_SHARE, HINT_MIN_TABS], [1 / 3, 6]);
  assert.equal(looksLost(212, 1), true);
  assert.equal(looksLost(30, 9), true);
  assert.equal(looksLost(30, 10), false);
  assert.equal(looksLost(5, 0), false);
});

test('a normal start shows nothing', async () => {
  const { button } = await start(30, 30);
  assert.equal((await button()).badge, '');
  assert.doesNotMatch((await button()).title, /Click to recover/);
});

test('a big drop shows a badge and says how many tabs there were', async () => {
  const { button } = await start(212, 1);
  assert.equal((await button()).badge, '!');
  assert.equal((await button()).title, 'Tab Nap\nYour last session had 212 tabs. Click to recover.');
});

test('with snapshots turned off there is no hint', async () => {
  const { button } = await start(212, 1, { lsr_settings: { schema: 1, snapshots: false, intervalMin: 5 } });
  assert.equal((await button()).badge, '');
});

test('the next snapshot does not wipe the hint, or become the session it speaks of', async () => {
  const { bg, button } = await start(40, 2);
  await bg.takeSnapshot(true);
  await bg.checkForLostTabs();
  assert.equal((await button()).badge, '!');
  assert.match((await button()).title, /had 40 tabs/);
});

test('clicking the button takes the hint away', async () => {
  const { ff, button } = await start(40, 1);
  ff.clickButton();
  await sleep(50);
  assert.equal((await button()).badge, '');
  assert.match((await button()).title, /Last snapshot/);
});

test('so do the tabs coming back', async () => {
  const { ff, button } = await start(12, 1);
  for (let i = 1; i < 12; i++) await ff.bg.tabs.create({ windowId: 1, url: url(i), discarded: true });
  await sleep(1300);
  assert.equal((await button()).badge, '');
});

test('turning snapshots off takes the hint away', async () => {
  const { ff, button } = await start(40, 1);
  await ff.page.runtime.sendMessage({ type: 'lsr-settings-set', settings: { snapshots: false } });
  await sleep(50);
  assert.equal((await button()).badge, '');
});

test('a snapshot problem is still named beneath the hint', () => {
  const text = LSR.tooltipText({ lost: 1500, error: { what: 'save' } });
  assert.match(text, /^Tab Nap\nYour last session had 1,500 tabs\. Click to recover\.\nSnapshot problem: could not save/);
});
