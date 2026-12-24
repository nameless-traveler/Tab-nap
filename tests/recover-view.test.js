'use strict';
// T-10: the Recover view, the manager's first screen.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bootManager } = require('./helpers/page.js');

const closedWindow = (n, names, ago = 60000) => ({
  lastModified: Date.now() - ago,
  // As in a real Firefox, a closed window's tabs say nothing about which was active or pinned.
  window: { tabs: names.map((x) => ({ url: `https://w${n}.example/${x}`, title: `${x} of ${n}`, active: false, pinned: false })) }
});

async function manager(recentlyClosed) {
  const p = bootManager({ recentlyClosed });
  await p.ready;
  await p.wait(100);
  return p;
}
const cards = (p) => p.$$('#recover-list .recover-item');
const restored = (p) => [...p.ff.wins.values()].map((w) => w.tabs);

test('a closed window is offered first thing, with its counts and first tabs, and one click restores it', async () => {
  const p = await manager([closedWindow(1, ['a', 'b', 'c', 'd', 'e'])]);
  assert.equal(p.$('main h2').textContent, 'Recover');
  assert.equal(cards(p).length, 1);
  assert.match(cards(p)[0].textContent, /Closed window.*1 window, 5 tabs not open now/s);
  assert.deepEqual([...cards(p)[0].querySelectorAll('li')].map((li) => li.textContent), ['a of 1', 'b of 1', 'c of 1', 'and 2 more']);
  assert.equal(p.$('#recover-empty').hidden, true);

  cards(p)[0].querySelector('button').click();
  await p.wait(200);
  const [w] = restored(p);
  assert.deepEqual(w.map((t) => t.url), ['a', 'b', 'c', 'd', 'e'].map((x) => `https://w1.example/${x}`));
  assert.deepEqual(w.filter((t) => !t.discarded).map((t) => t.url), ['https://w1.example/a'], 'one tab loads');
  assert.equal(p.$('#result-title').textContent, 'Restore finished');
  assert.equal(p.$('#bar').hidden, true, 'the bar does not linger with nothing selected');
  assert.equal(cards(p).length, 0, 'what is open again is no longer offered');
});

test('with nothing to recover it says why and shows where session files are', async () => {
  const p = await manager([]);
  assert.equal(cards(p).length, 0);
  assert.equal(p.$('#recover-empty').hidden, false);
  assert.match(p.$('#recover-empty').textContent, /Nothing to recover.*session file.*drop it anywhere/);
  assert.equal(p.$('#help').open, true);
});

test('only a few entries are listed until asked for more', async () => {
  const p = await manager(Array.from({ length: 8 }, (_, i) => closedWindow(i, ['a', 'b'], (i + 1) * 60000)));
  assert.equal(cards(p).length, 5);
  assert.equal(p.$('#recover-more').textContent, 'Show 3 more');
  p.$('#recover-more').click();
  await p.wait(100);
  assert.equal(cards(p).length, 8);
  assert.equal(p.$('#recover-more').hidden, true);
});
