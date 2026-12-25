'use strict';
// T-04: the person is told what is saved, and can turn it off in one click.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bootManager } = require('./helpers/page.js');
const { loadBackground } = require('./helpers/load-background.js');

const record = (id) => ({
  schema: 1, id, time: Date.now() - 60000, source: 'auto', sig: id, tabCount: 1,
  windows: [{ kind: 'open', label: 'Window 1', tabs: [{ url: `https://a.example/${id}`, title: id }] }]
});

async function manager(storage) {
  const p = bootManager({ storage });
  await p.ready;
  await p.wait(100);
  return p;
}
const stored = async (p) => p.ff.page.storage.local.get(['lsr_settings', 'lsr_snapshots']);
const notice = (p) => p.$('#first-run');
async function click(p, sel) { p.$(sel).click(); await p.wait(100); }

test('a new install is told what is saved, where, for how long, and how to find the button', async () => {
  const p = await manager();
  assert.equal(notice(p).hidden, false);
  const text = notice(p).textContent.replace(/\s+/g, ' ');
  for (const fact of [/address and title/, /every 5 minutes/, /windows you close/, /on this computer/, /never sent anywhere/,
    /Private windows are never saved/, /last hour/, /one an hour for a day/, /one a day for two weeks/, /last 40/, /60 days/,
    /Pin to Toolbar/, /Alt\+Shift\+N/]) assert.match(text, fact);
  assert.equal((await stored(p)).lsr_settings.notice, 'new');
});

test('Keep snapshots: the notice goes and does not come back', async () => {
  const p = await manager();
  await p.bg.takeSnapshot(true);
  await click(p, '#first-run-keep');
  assert.equal(notice(p).hidden, true);
  const s = await stored(p);
  assert.equal(s.lsr_settings.notice, 'answered');
  assert.notEqual(s.lsr_settings.snapshots, false);
  const again = p.reopen();
  await p.wait(100);
  assert.equal(again.querySelector('#first-run').hidden, true);
});

test('Turn off on a new install: nothing that was saved is left, and nothing more is saved', async () => {
  const p = await manager();
  p.ff.wins.set(1, { id: 1, tabs: [{ id: 5, windowId: 1, url: 'https://a.example/open', title: 'open' }] });
  await p.bg.takeSnapshot(true);
  assert.equal((await stored(p)).lsr_snapshots.length, 1);
  assert.match(p.$('#first-run-saved').textContent, /also deletes anything saved so far/);

  await click(p, '#first-run-off');
  const s = await stored(p);
  assert.deepEqual(s.lsr_snapshots, []);
  assert.deepEqual([s.lsr_settings.snapshots, s.lsr_settings.notice], [false, 'answered']);
  assert.equal(await p.bg.takeSnapshot(false), null);
  assert.equal(notice(p).hidden, true);
});

test('Turn off with history from before the notice existed: the history stays', async () => {
  const p = await manager({ lsr_snapshots: [record('old-1'), record('old-2')] });
  assert.equal(notice(p).hidden, false);
  assert.match(p.$('#first-run-saved').textContent, /already saved stays/);
  await click(p, '#first-run-off');
  const s = await stored(p);
  assert.deepEqual(s.lsr_snapshots.map((x) => x.id), ['old-1', 'old-2']);
  assert.deepEqual([s.lsr_settings.snapshots, s.lsr_settings.notice], [false, 'answered']);
});

test('no notice for someone who has already turned snapshots off', async () => {
  const p = await manager({ lsr_settings: { schema: 1, snapshots: false, intervalMin: 5 } });
  assert.equal(notice(p).hidden, true);
});

test('switching snapshots in the panel answers the notice; changing only the interval does not', async () => {
  const { ff } = await loadBackground();
  const send = (settings) => ff.page.runtime.sendMessage({ type: 'lsr-settings-set', settings });
  const read = async () => (await ff.page.storage.local.get('lsr_settings')).lsr_settings.notice;
  await send({ snapshots: true, intervalMin: 30 });
  assert.equal(await read(), 'new');
  await send({ snapshots: false, intervalMin: 30 });
  assert.equal(await read(), 'answered');
});

test('settings from a newer version are not written to, and no notice is shown over them', async () => {
  const newer = { schema: 9, anything: true };
  const p = await manager({ lsr_settings: newer });
  assert.equal(notice(p).hidden, true);
  assert.deepEqual((await stored(p)).lsr_settings, newer);
});
