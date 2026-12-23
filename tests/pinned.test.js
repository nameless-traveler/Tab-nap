'use strict';
// Pinned tabs keep their order, whichever tab is the one that loads.
const test = require('node:test');
const assert = require('node:assert/strict');

global.LSR = require('../extension/lib/lsr.js');
const { makeFirefox } = require('./helpers/fake-firefox.js');

const tabs = Array.from({ length: 6 }, (_, i) => ({ url: `https://p.example/${i}`, title: `p ${i}`, pinned: i < 3 }));
const want = tabs.map((t) => t.url);

function boot() {
  const ff = makeFirefox();
  global.browser = ff.bg;
  const path = require.resolve('../extension/background.js');
  delete require.cache[path];
  return { ff, bg: require(path) };
}

for (const loadIndex of [0, 1, 2, 4]) {
  test(`order is kept when tab ${loadIndex} is the one that loads`, async () => {
    const { ff, bg } = boot();
    await bg.runRestore([{ label: 'P', loadIndex, tabs }], { target: 'window' });
    const [w] = [...ff.wins.values()];
    assert.deepEqual(w.tabs.map((t) => t.url), want);
    assert.deepEqual(w.tabs.map((t) => !!t.pinned), tabs.map((t) => t.pinned));
  });
}

test('order is kept when a restore is stopped and finished', async () => {
  const { ff, bg } = boot();
  const { create } = ff.bg.tabs;
  ff.bg.tabs.create = async (p) => {
    ff.bg.tabs.create = create;
    const t = await create(p);
    await ff.page.runtime.sendMessage({ type: 'lsr-cancel' });
    return t;
  };
  await bg.runRestore([{ label: 'P', loadIndex: 2, tabs }], { target: 'window' });
  await ff.page.runtime.sendMessage({ type: 'lsr-resume', windowId: 1 });
  while (bg.getState().running) await new Promise((r) => setTimeout(r, 1));
  const [w] = [...ff.wins.values()];
  assert.deepEqual(w.tabs.map((t) => t.url), want);
});
