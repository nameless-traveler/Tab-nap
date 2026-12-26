'use strict';
// T-07: what is never saved, pausing, and Delete all meaning it.
const test = require('node:test');
const assert = require('node:assert/strict');
const LSR = require('../extension/lib/lsr.js');
const { loadBackground } = require('./helpers/load-background.js');
const { bootManager } = require('./helpers/page.js');

test('the never-save list takes host names, wildcards and pasted addresses, and names what it cannot use', () => {
  const r = LSR.parseExclusions('Bank.Example\n*.internal.example\nhttps://docs.example/d/secret?x=1\nintranet:8080\n\n  bank.example  \nnot a host\nfoo*.example\n*.');
  assert.deepEqual(r.patterns, ['bank.example', '*.internal.example', 'docs.example', 'intranet']);
  assert.deepEqual(r.invalid, ['not a host', 'foo*.example', '*.']);
});

test('a host name matches that host only; *. also matches everything under it', () => {
  const hit = (url) => LSR.isExcluded(url, ['bank.example', '*.internal.example']);
  for (const url of ['https://bank.example/a', 'http://BANK.example:81/', 'https://internal.example/', 'https://a.b.internal.example/x']) assert.equal(hit(url), true, url);
  for (const url of ['https://www.bank.example/', 'https://notbank.example/', 'https://notinternal.example/', 'https://a.example/?u=https://bank.example', 'not a url']) assert.equal(hit(url), false, url);
});

const HOUR = 3600000;
const tab = (url) => ({ url, title: url });
/** A background page with these windows open and this recently closed list (newest first). */
async function boot({ open = [], closed = [], storage } = {}) {
  const list = closed.slice();
  const { ff, bg } = await loadBackground({ recentlyClosed: list, storage });
  open.forEach((urls, w) => ff.wins.set(w + 1, { id: w + 1, tabs: urls.map((u, i) => ({ id: 100 * (w + 1) + i, windowId: w + 1, ...tab(u) })) }));
  const send = (m) => ff.page.runtime.sendMessage(m);
  return {
    ff, bg, send,
    close(t, ...urls) { list.unshift({ lastModified: t, window: { tabs: urls.map(tab) } }); },
    async saved() {
      const { lsr_snapshots = [] } = await ff.page.storage.local.get('lsr_snapshots');
      return lsr_snapshots.map((s) => `${s.source}: ` + s.windows.map((w) => w.tabs.map((t) => t.url).join(' ')).join(' | ')).sort();
    },
    exclude: (patterns) => send({ type: 'lsr-settings-set', settings: { exclude: patterns } }),
    settings: async () => (await ff.page.storage.local.get('lsr_settings')).lsr_settings
  };
}

test('excluded tabs are left out of snapshots and the archive; a window of only those is not saved', async () => {
  const f = await boot({ open: [['https://a.example/', 'https://bank.example/x'], ['https://bank.example/y']] });
  await f.exclude(['bank.example']);
  f.close(Date.now(), 'https://bank.example/z', 'https://b.example/');
  f.close(Date.now() + 1, 'https://bank.example/only');
  await f.bg.takeSnapshot(true);
  await f.bg.archiveClosedWindows();
  assert.deepEqual(await f.saved(), ['auto: https://a.example/', 'closed: https://b.example/']);
});

test('changing the list does not switch snapshots on or off, and survives other settings changes', async () => {
  const f = await boot();
  await f.send({ type: 'lsr-settings-set', settings: { snapshots: false, intervalMin: 30 } });
  await f.exclude(['bank.example']);
  await f.send({ type: 'lsr-settings-set', settings: { snapshots: true, intervalMin: 10 } });
  const s = await f.settings();
  assert.deepEqual([s.snapshots, s.intervalMin, s.exclude], [true, 10, ['bank.example']]);
});

test('a window already archived is not archived again when the list changes', async () => {
  const f = await boot();
  f.close(5, 'https://a.example/', 'https://bank.example/');
  f.close(Date.now(), 'https://a.example/1', 'https://bank.example/1');
  await f.bg.archiveClosedWindows();
  const before = await f.saved();
  await f.exclude(['bank.example']);
  await f.bg.archiveClosedWindows();
  assert.deepEqual(await f.saved(), before);
});

for (const until of ['hour', 'restart']) {
  test(`paused (until ${until}): nothing is saved, not even later; Resume carries on`, async () => {
    const f = await boot({ open: [['https://a.example/']] });
    f.close(Date.now() - 1000, 'https://before.example/');
    assert.equal((await f.send({ type: 'lsr-snap-pause', until })).ok, true);
    assert.equal(await f.bg.takeSnapshot(false), null);
    f.close(Date.now(), 'https://during.example/');
    await f.bg.archiveClosedWindows();
    assert.deepEqual(await f.saved(), ['closed: https://before.example/']);
    const { pause } = await f.send({ type: 'lsr-snap-list' });
    assert.equal(pause.to === null, until === 'restart');
    assert.match(await f.ff.bg.browserAction.getTitle({}), /Snapshots paused/);

    await f.send({ type: 'lsr-snap-pause', until: null });
    await new Promise((r) => setTimeout(r, 5));
    f.close(Date.now(), 'https://after.example/');
    await f.bg.archiveClosedWindows();
    await f.bg.takeSnapshot(false);
    assert.deepEqual(await f.saved(), ['auto: https://a.example/', 'closed: https://after.example/', 'closed: https://before.example/']);
    assert.doesNotMatch(await f.ff.bg.browserAction.getTitle({}), /paused/);
  });
}

test('a new start ends "until Firefox restarts" but not the hour', async () => {
  const now = Date.now();
  const stored = (to) => ({ lsr_settings: { schema: 1, snapshots: true, intervalMin: 5, skip: [{ from: now - 1000, to, why: 'pause' }] } });
  const restarted = await boot({ storage: stored(null) });
  assert.equal((await restarted.send({ type: 'lsr-snap-list' })).pause, null);
  const hour = await boot({ storage: stored(now + HOUR) });
  assert.deepEqual((await hour.send({ type: 'lsr-snap-list' })).pause, { to: now + HOUR });
});

test('windows closed while snapshots were off are not archived when they are switched on again', async () => {
  const f = await boot();
  await f.send({ type: 'lsr-settings-set', settings: { snapshots: false } });
  f.close(Date.now(), 'https://while-off.example/');
  await new Promise((r) => setTimeout(r, 5));
  await f.send({ type: 'lsr-settings-set', settings: { snapshots: true } });
  await f.bg.archiveClosedWindows();
  assert.deepEqual(await f.saved(), []);
});

test('Delete all, and deleting one closed window, stay deleted', async () => {
  const f = await boot();
  f.close(Date.now() - 2000, 'https://one.example/');
  f.close(Date.now() - 1000, 'https://two.example/');
  await f.bg.archiveClosedWindows();
  const { items } = await f.send({ type: 'lsr-snap-list' });
  await f.send({ type: 'lsr-snap-delete', id: items.find((s) => s.time < Date.now() - 1500).id });
  await f.bg.archiveClosedWindows();
  assert.deepEqual(await f.saved(), ['closed: https://two.example/']);
  await f.send({ type: 'lsr-snap-clear' });
  await new Promise((r) => setTimeout(r, 5));
  f.close(Date.now(), 'https://new.example/');
  await f.bg.archiveClosedWindows();
  assert.deepEqual(await f.saved(), ['closed: https://new.example/']);
});

test('manager: the list is saved and its bad lines named; the export buttons and Delete all say what they cover', async () => {
  const p = bootManager({ storage: { lsr_snapshots: [{ schema: 1, id: 's', time: Date.now(), source: 'auto', sig: 's', tabCount: 1,
    windows: [{ kind: 'open', label: 'Window 1', tabs: [{ url: 'https://a.example/', title: 'a' }] }] }] } });
  await p.ready;
  await p.wait(100);
  p.$('#exclude-list').value = 'bank.example\nnot a host';
  p.$('#exclude-save').click();
  await p.wait(100);
  assert.deepEqual((await p.ff.page.storage.local.get('lsr_settings')).lsr_settings.exclude, ['bank.example']);
  assert.match(p.$('#exclude-status').textContent, /1 address saved.*not a host/);
  for (const id of ['#backup-note', '#export-note']) assert.match(p.$(id).textContent, /contains the address and title of every/);
  let asked = '';
  p.w.confirm = (text) => { asked = text; return false; };
  p.$('#snap-clear').click();
  await p.wait(100);
  assert.match(asked, /all snapshots and archived closed windows.*settings.*never-save list.*kept/s);
});

test('manager: one click pauses, one click resumes', async () => {
  const p = bootManager();
  await p.ready;
  await p.wait(100);
  assert.equal(p.$('#pause-resume').hidden, true);
  p.$('#pause-hour').click();
  await p.wait(100);
  assert.match(p.$('#pause-state').textContent, /Paused until/);
  assert.equal(p.$('#pause-hour').hidden, true);
  p.$('#pause-resume').click();
  await p.wait(100);
  assert.equal(p.$('#pause-state').textContent, '');
  p.$('#pause-restart').click();
  await p.wait(100);
  assert.match(p.$('#pause-state').textContent, /until Firefox restarts/);
});
