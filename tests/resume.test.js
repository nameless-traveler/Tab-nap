'use strict';
// T-13: a stopped restore can be finished, opening only what is missing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bootManager } = require('./helpers/page.js');

global.LSR = require('../extension/lib/lsr.js');
const { makeFirefox } = require('./helpers/fake-firefox.js');

/** A fresh fake Firefox with a freshly loaded background page. */
function boot() {
  const ff = makeFirefox();
  global.browser = ff.bg;
  const path = require.resolve('../extension/background.js');
  delete require.cache[path];
  const bg = require(path);
  const send = (msg) => ff.page.runtime.sendMessage(msg);
  const done = async () => { while (bg.getState().running) await new Promise((r) => setTimeout(r, 1)); };
  return {
    ff, bg, done,
    wins: () => [...ff.wins.values()],
    /** Press Stop as soon as `n` more tabs have been made (windows count as one each). */
    stopAfter(n) {
      const { create } = ff.bg.tabs;
      const createWindow = ff.bg.windows.create;
      const count = async () => {
        if (--n !== 0) return;
        ff.bg.tabs.create = create;
        ff.bg.windows.create = createWindow;
        await send({ type: 'lsr-cancel' });
      };
      ff.bg.tabs.create = async (p) => { const t = await create(p); await count(); return t; };
      ff.bg.windows.create = async (p) => { const w = await createWindow(p); await count(); return w; };
    },
    async restore(groups, options) {
      await bg.runRestore(groups, Object.assign({ target: 'window' }, options));
    },
    async resume(windowId = 1) {
      const res = await send({ type: 'lsr-resume', windowId });
      await done();
      return res;
    },
    send
  };
}

const mk = (name, n, extra = () => ({})) =>
  Array.from({ length: n }, (_, i) => ({ url: `https://${name}.example/${i}`, title: `${name} ${i}`, ...extra(i) }));
const urls = (w) => w.tabs.map((t) => t.url);
const loaded = (w) => w.tabs.filter((t) => !t.discarded).map((t) => t.url);
const want = (tabs) => tabs.map((t) => t.url);

test('the half-done window is filled and the other windows follow, nothing twice', async () => {
  const f = boot();
  const a = mk('a', 8);
  a[6] = { ...a[1] }; // a duplicate the person wants: it must come back as two tabs
  const b = mk('b', 3);
  f.stopAfter(3);
  await f.restore([{ label: 'A', loadIndex: 0, tabs: a }, { label: 'B', loadIndex: 1, tabs: b }]);
  assert.deepEqual(f.wins().map(urls), [want(a).slice(0, 3)]);
  assert.equal(f.bg.getState().remaining, 8);

  assert.deepEqual(await f.resume(), { ok: true });
  assert.deepEqual(f.wins().map(urls), [want(a), want(b)]);
  assert.deepEqual(f.wins().map(loaded), [[a[0].url], [b[1].url]], 'one loading tab per window');
  const s = f.bg.getState();
  assert.deepEqual([s.total, s.done, s.loaded, s.waiting, s.cancelled, s.remaining], [8, 8, 1, 7, false, 0]);
});

test('missing tabs go back to the left of a loading tab further along', async () => {
  const f = boot();
  const a = mk('a', 10);
  f.stopAfter(4); // the loading tab (8), then 0, 1, 2
  await f.restore([{ label: 'A', loadIndex: 8, tabs: a }]);
  assert.deepEqual(urls(f.wins()[0]), [0, 1, 2, 8].map((i) => a[i].url));
  await f.resume();
  assert.deepEqual(urls(f.wins()[0]), want(a));
  assert.deepEqual(loaded(f.wins()[0]), [a[8].url]);
});

test('if the half-done window was closed, only the missing tabs open, in a new one', async () => {
  const f = boot();
  const a = mk('a', 6);
  f.stopAfter(3);
  await f.restore([{ label: 'A', loadIndex: 0, tabs: a }]);
  f.ff.wins.clear();
  await f.resume();
  assert.equal(f.wins().length, 1);
  assert.deepEqual(urls(f.wins()[0]), want(a).slice(3));
  assert.equal(loaded(f.wins()[0]).length, 1);
});

test('current-window mode: the loading tab that was still due loads once', async () => {
  const f = boot();
  f.ff.wins.set(1, { id: 1, tabs: [{ id: 999, windowId: 1, url: 'moz-extension://x/manager', discarded: false }] });
  const a = mk('a', 6);
  f.stopAfter(2);
  await f.restore([{ label: 'A', loadIndex: 4, tabs: a }], { target: 'current', windowId: 1 });
  await f.resume(1);
  assert.deepEqual(urls(f.wins()[0]), ['moz-extension://x/manager', ...want(a)]);
  assert.deepEqual(loaded(f.wins()[0]), ['moz-extension://x/manager', a[4].url]);
});

test('current-window mode: a loading tab already opened is not joined by a second one', async () => {
  const f = boot();
  f.ff.wins.set(1, { id: 1, tabs: [{ id: 999, windowId: 1, url: 'moz-extension://x/manager', discarded: false }] });
  const a = mk('a', 6);
  f.stopAfter(2);
  await f.restore([{ label: 'A', loadIndex: 0, tabs: a }], { target: 'current', windowId: 1 });
  await f.resume(1);
  assert.deepEqual(urls(f.wins()[0]), ['moz-extension://x/manager', ...want(a)]);
  assert.deepEqual(loaded(f.wins()[0]), ['moz-extension://x/manager', a[0].url]);
});

test('a resumed restore can be stopped and resumed again', async () => {
  const f = boot();
  const a = mk('a', 9);
  f.stopAfter(3);
  await f.restore([{ label: 'A', loadIndex: 0, tabs: a }]);
  f.stopAfter(3);
  await f.resume();
  assert.equal(f.bg.getState().remaining, 3);
  await f.resume();
  assert.deepEqual(f.wins().map(urls), [want(a)]);
});

test('there is nothing to resume after a finished restore, or once a new one has started', async () => {
  const f = boot();
  f.stopAfter(2);
  await f.restore([{ label: 'A', loadIndex: 0, tabs: mk('a', 5) }]);
  await f.restore([{ label: 'B', loadIndex: 0, tabs: mk('b', 2) }]);
  assert.equal((await f.resume()).ok, false);
  assert.equal(f.wins().length, 2);
});

test('Stop pressed after the last tab leaves nothing to resume', async () => {
  const f = boot();
  f.stopAfter(3);
  await f.restore([{ label: 'A', loadIndex: 0, tabs: mk('a', 3) }]);
  assert.equal(f.bg.getState().remaining, 0);
  assert.equal((await f.resume()).ok, false);
});

/** The manager page, with a restore that is stopped after `n` tabs. */
async function stoppedInManager(n) {
  const p = bootManager();
  const { create } = p.ff.bg.tabs;
  let left = n;
  p.ff.bg.tabs.create = async (props) => {
    const t = await create(props);
    if (--left === 0) await p.ff.page.runtime.sendMessage({ type: 'lsr-cancel' });
    return t;
  };
  await p.drop('recovery.jsonlz4');
  p.$('#restore').click();
  await p.wait(200);
  return p;
}
const openTabs = (p) => [...p.ff.wins.values()].reduce((n, w) => n + w.tabs.length, 0);

test('manager: a stopped restore offers the rest, and finishing it removes the offer', async () => {
  const p = await stoppedInManager(5);
  assert.equal(p.$('#result-title').textContent, 'Restore stopped');
  // The fixture's windows hold 3, 61 and 1 tabs Firefox will open, plus one about: page it refuses.
  assert.equal(openTabs(p), 7);
  assert.equal(p.$('#resume').hidden, false);
  assert.equal(p.$('#resume').textContent, 'Restore the rest (58 tabs)');

  p.$('#resume').click();
  await p.wait(200);
  assert.equal(openTabs(p), 65);
  assert.equal(p.$('#result-title').textContent, 'Restore finished');
  assert.equal(p.$('#resume').hidden, true);
});

test('manager: a reopened page still offers the rest', async () => {
  const p = await stoppedInManager(5);
  const doc = p.reopen();
  await p.wait(100);
  assert.equal(doc.querySelector('#result').hidden, false);
  assert.equal(doc.querySelector('#resume').textContent, 'Restore the rest (58 tabs)');
});
