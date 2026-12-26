'use strict';
/*
 * Stored data: versions, and what happens to data this version cannot read.
 * The rules are written in extension/lib/lsr.js ("Stored data: versions") and
 * recorded in docs/TASKS.md under T-06:
 *   - automatic actions never delete, overwrite or rewrite what they cannot read
 *   - a container that is not recognised is not written to at all, and snapshots pause
 *   - the person's own "Delete all" erases everything
 *   - changing settings touches only settings and keeps fields it does not know
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadBackground } = require('./helpers/load-background.js');

const SNAPS = 'lsr_snapshots';
const SETTINGS = 'lsr_settings';
const DAY = 86400000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * tests/fixtures/storage-v1.json is FROZEN: it is what version 1.1.1 (no `schema` anywhere) really
 * wrote to storage.local, captured from that code with invented tabs. It stands for data already on
 * people's computers. Never edit or regenerate it; the test that loads it must keep passing.
 */
const V1 = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'storage-v1.json'), 'utf8'));
const FIXTURE_NOW = 1796716000000;

/** A copy of the version 1 data with its times moved to the present, so retention keeps it. */
function v1Data() {
  const data = JSON.parse(JSON.stringify(V1));
  const shift = Date.now() - FIXTURE_NOW;
  data.lsr_snapshots.forEach((s) => { s.time += shift; });
  return data;
}

const tab = (url) => ({ id: Math.random(), url, title: 'T ' + url });
const putWindow = (ff, id, tabs) => ff.wins.set(id, { id, tabs: tabs.map((t) => ({ windowId: id, ...t })) });
const stored = (ff, key) => JSON.parse(ff.store.get(key));
const ask = (ff, msg) => ff.page.runtime.sendMessage(msg);

/** The settings record apart from the spans never to be archived, which have their own tests. */
const withoutSkips = (record) => { const { skip, ...rest } = record; return rest; };

test('version 1 data, as written before versions existed, loads with the current code', async () => {
  const data = v1Data();
  data.lsr_snapshots.forEach((s) => assert.ok(!('schema' in s), 'the fixture really predates the schema'));
  assert.ok(!('schema' in data.lsr_settings));

  const { ff, bg } = await loadBackground({ storage: data });
  assert.deepEqual(bg.getSettings(), { snapshots: true, intervalMin: 30 });
  assert.equal(ff.alarms.get('lsr-snapshot').periodInMinutes, 30);

  const list = await ask(ff, { type: 'lsr-snap-list' });
  assert.equal(list.unreadable, 0);
  assert.equal(list.paused, null);
  assert.deepEqual(list.items.map((i) => [i.source, i.tabCount, i.windowCount]), [['auto', 4, 2], ['auto', 2, 1], ['closed', 2, 1]]);

  const full = await ask(ff, { type: 'lsr-snap-get', id: list.items[0].id });
  assert.equal(full.windows[0].tabs[0].pinned, true);
  assert.equal(full.windows[0].tabs[2].active, true);
  assert.equal(full.windows[1].tabs[0].url, 'https://news.example/today');
  assert.deepEqual(ff.writes, [], 'looking at old data changes nothing');
});

test('new snapshots and settings carry the schema; version 1 records beside them are left as they were', async () => {
  const data = v1Data();
  const { ff, bg } = await loadBackground({ storage: data });
  putWindow(ff, 1, [tab('https://new.example/1')]);
  assert.notEqual(await bg.takeSnapshot(true), null);
  ff.setClosed([{ lastModified: Date.now() - 5000, window: { tabs: [{ url: 'https://closed.example/1', title: 'C' }] } }]);
  await bg.archiveClosedWindows();

  const list = stored(ff, SNAPS);
  const fresh = list.filter((s) => !data.lsr_snapshots.some((old) => old.id === s.id));
  assert.equal(fresh.length, 2);
  fresh.forEach((s) => assert.equal(s.schema, 1, 'every new record is stamped'));
  data.lsr_snapshots.forEach((old) => {
    assert.deepEqual(list.find((s) => s.id === old.id), old, 'a version 1 record is not rewritten just because something else was saved');
  });

  await ask(ff, { type: 'lsr-settings-set', settings: { snapshots: true, intervalMin: 10 } });
  assert.deepEqual(stored(ff, SETTINGS), { schema: 1, snapshots: true, intervalMin: 10 });
});

test('fields this version does not know survive a rewrite, in snapshots and in settings', async () => {
  const data = v1Data();
  const extra = { ...data.lsr_snapshots[1], schema: 1, id: 'with-extras', note: 'added by a later 1.x release' };
  extra.windows[0].tabs[0].mood = 'calm';
  const { ff, bg } = await loadBackground({
    storage: { [SNAPS]: [extra], [SETTINGS]: { schema: 1, snapshots: true, intervalMin: 5, addedLater: { a: [1, 2] } } }
  });
  putWindow(ff, 1, [tab('https://new.example/1')]);
  await bg.takeSnapshot(true);
  assert.deepEqual(stored(ff, SNAPS).find((s) => s.id === 'with-extras'), extra);

  await ask(ff, { type: 'lsr-settings-set', settings: { snapshots: false, intervalMin: 15 } });
  assert.deepEqual(withoutSkips(stored(ff, SETTINGS)), { schema: 1, snapshots: false, intervalMin: 15, addedLater: { a: [1, 2] }, notice: 'answered' });
});

test('case 1: saving, pruning, archiving, the timer and settings never delete or rewrite what this version cannot read', async () => {
  const now = Date.now();
  const data = v1Data();
  const unreadable = [
    { schema: 2, id: 'from-the-future', time: now - 400 * DAY, source: 'auto', tabCount: 9, shape: { is: ['different'] } }, // old enough that pruning would drop an ordinary one
    { id: 'no-windows', time: now - 1000, source: 'auto', tabCount: 2 },
    { schema: 'two', id: 'odd-version', time: now - 1000, source: 'closed', tabCount: 1, windows: [] },
    null, 7, 'text'
  ];
  const ancient = { ...data.lsr_snapshots[1], id: 'ancient', time: now - 400 * DAY }; // readable, and old: pruning still thins this one
  const { ff, bg } = await loadBackground({ storage: { [SNAPS]: [...data.lsr_snapshots, ancient, ...unreadable], [SETTINGS]: data.lsr_settings } });
  const untouched = (step) => assert.deepEqual(stored(ff, SNAPS).slice(-unreadable.length), unreadable, 'after ' + step + ' they are written back exactly as they were, in order');

  putWindow(ff, 1, [tab('https://new.example/1')]);
  assert.notEqual(await bg.takeSnapshot(true), null);
  untouched('saving a snapshot (which also prunes)');

  ff.setClosed([{ lastModified: now - 5000, window: { tabs: [{ url: 'https://closed.example/1', title: 'C' }] } }]);
  await bg.archiveClosedWindows();
  untouched('archiving a closed window');

  ff.wins.get(1).tabs.push({ windowId: 1, ...tab('https://new.example/2') });
  ff.fireAlarm('lsr-snapshot');
  await sleep(30);
  untouched('the timer');

  await ask(ff, { type: 'lsr-snap-delete', id: data.lsr_snapshots[0].id });
  untouched('deleting one snapshot');

  const writesBefore = ff.writes.length;
  await ask(ff, { type: 'lsr-settings-set', settings: { snapshots: true, intervalMin: 10 } });
  assert.deepEqual(ff.writes.slice(writesBefore), [SETTINGS], 'changing settings does not write to the snapshots');
  untouched('changing settings');

  const ids = stored(ff, SNAPS).map((s) => s && s.id);
  assert.ok(!ids.includes('ancient'), 'a readable record that is due to go is still pruned');
  assert.ok(!ids.includes(data.lsr_snapshots[0].id), 'and the one that was deleted is gone');
  assert.equal(stored(ff, SNAPS).filter((s) => s && s.schema === 1).length, 3, 'the snapshots and the archived window that were added');

  const list = await ask(ff, { type: 'lsr-snap-list' });
  assert.equal(list.unreadable, unreadable.length, 'they are counted for the panel, not hidden');
  assert.ok(!list.items.some((i) => ['from-the-future', 'no-windows', 'odd-version'].includes(i.id)));
});

test('case 2: a container that is not recognised is not written to at all, and snapshots pause with a message', async () => {
  const containers = [{ schema: 2, items: [{ id: 'x', windows: [] }] }, 'a string', 42, null, true];
  for (const value of containers) {
    const label = JSON.stringify(value);
    const { ff, bg } = await loadBackground({ storage: { [SNAPS]: value } });
    const before = ff.store.get(SNAPS);

    putWindow(ff, 1, [tab('https://new.example/1')]);
    assert.equal(await bg.takeSnapshot(true), null, 'saving: ' + label);
    ff.setClosed([{ lastModified: Date.now() - 5000, window: { tabs: [{ url: 'https://closed.example/1', title: 'C' }] } }]);
    await bg.archiveClosedWindows();
    ff.fireAlarm('lsr-snapshot');
    await sleep(30);
    const deleted = await ask(ff, { type: 'lsr-snap-delete', id: 'x' });
    assert.equal(deleted.ok, false);
    const manual = await ask(ff, { type: 'lsr-snap-now' });
    assert.equal(manual.ok, false);
    assert.match(manual.error, /^Snapshots are paused\..*does not recognise/s);

    const list = await ask(ff, { type: 'lsr-snap-list' });
    assert.equal(list.paused.reason, 'container');
    assert.match(list.paused.message, /Snapshots are paused/);
    assert.deepEqual(list.items, []);
    assert.equal(ff.store.get(SNAPS), before, 'byte for byte the same: ' + label);
    assert.ok(!ff.writes.includes(SNAPS), 'never written to: ' + label);

    // Settings are a separate thing and can still be changed.
    assert.equal((await ask(ff, { type: 'lsr-settings-set', settings: { snapshots: true, intervalMin: 15 } })).ok, true);
    assert.deepEqual(ff.writes, [SETTINGS]);

    // The person's own Delete all is the way out, and then snapshots work again.
    await ask(ff, { type: 'lsr-snap-clear' });
    assert.deepEqual(stored(ff, SNAPS), []);
    assert.equal((await ask(ff, { type: 'lsr-snap-list' })).paused, null);
    assert.notEqual(await bg.takeSnapshot(true), null, 'snapshots resume once the container is fine again');
  }
});

test('case 3: the person\'s own Delete all erases everything, including entries this version cannot read', async () => {
  const data = v1Data();
  const unreadable = [{ schema: 2, id: 'future', time: Date.now(), source: 'auto', tabCount: 1, windows: 'new shape' }, null, 'text'];
  const { ff } = await loadBackground({ storage: { [SNAPS]: [...data.lsr_snapshots, ...unreadable], [SETTINGS]: data.lsr_settings } });
  assert.equal((await ask(ff, { type: 'lsr-snap-list' })).unreadable, 3, 'the count the confirmation will quote');
  assert.deepEqual(await ask(ff, { type: 'lsr-snap-clear' }), { ok: true });
  assert.deepEqual(stored(ff, SNAPS), []);
  assert.deepEqual(withoutSkips(stored(ff, SETTINGS)), { ...data.lsr_settings, schema: 1 }, 'no setting is changed by Delete all');
  assert.deepEqual(stored(ff, SETTINGS).skip.map((s) => [s.from, s.why]), [[0, 'deleted']], 'what was erased stays erased');
});

test('case 4a: a settings change touches only the settings, and keeps the fields it does not know', async () => {
  const data = v1Data();
  const settings = { schema: 1, snapshots: true, intervalMin: 5, addedLater: { keep: 'me' } };
  const { ff } = await loadBackground({ storage: { [SNAPS]: data.lsr_snapshots, [SETTINGS]: settings } });
  const res = await ask(ff, { type: 'lsr-settings-set', settings: { snapshots: false, intervalMin: 60 } });
  assert.deepEqual(res, { ok: true, settings: { snapshots: false, intervalMin: 60 } });
  assert.deepEqual(withoutSkips(stored(ff, SETTINGS)), { schema: 1, snapshots: false, intervalMin: 60, addedLater: { keep: 'me' }, notice: 'answered' });
  assert.deepEqual(ff.writes, [SETTINGS], 'the snapshots were not written');
  assert.deepEqual(stored(ff, SNAPS), data.lsr_snapshots);
});

test('case 4b: settings from a newer version (or damaged) are never overwritten; automatic snapshots wait, and the person is told', async () => {
  const values = [{ schema: 2, snapshots: false, intervalSeconds: 90 }, { schema: 'two' }, 'text', [], null];
  for (const value of values) {
    const label = JSON.stringify(value);
    const { ff, bg } = await loadBackground({ storage: { [SETTINGS]: value } });
    const before = ff.store.get(SETTINGS);

    assert.deepEqual(bg.getSettings(), { snapshots: true, intervalMin: 5 }, 'only defaults to show: ' + label);
    assert.equal(ff.alarms.has('lsr-snapshot'), false, 'no timer: the person may have turned snapshots off, and we cannot tell');
    putWindow(ff, 1, [tab('https://new.example/1')]);
    assert.equal(await bg.takeSnapshot(false), null);
    ff.setClosed([{ lastModified: Date.now() - 5000, window: { tabs: [{ url: 'https://closed.example/1', title: 'C' }] } }]);
    await bg.archiveClosedWindows();
    assert.ok(!ff.store.has(SNAPS), 'nothing saved automatically');

    const list = await ask(ff, { type: 'lsr-snap-list' });
    assert.equal(list.paused.reason, 'settings');
    assert.match(list.paused.message, /Automatic snapshots are paused.*newer version/s);

    const change = await ask(ff, { type: 'lsr-settings-set', settings: { snapshots: true, intervalMin: 10 } });
    assert.equal(change.ok, false);
    assert.match(change.error, /newer version/);
    assert.equal(ff.store.get(SETTINGS), before, 'left exactly as it was: ' + label);
    assert.ok(!ff.writes.includes(SETTINGS));

    assert.deepEqual(await ask(ff, { type: 'lsr-snap-now' }), { ok: true, saved: true }, 'a snapshot the person asks for still works');
  }
});
