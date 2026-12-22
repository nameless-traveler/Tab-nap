'use strict';
/*
 * Snapshot health and visibility (T-05): can the person see that the safety net works?
 * The last snapshot and whether the open windows have changed since, a plain message when a write
 * fails (with a way to retry), a warning when snapshots are off or have gone quiet, and the
 * toolbar button's tooltip.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground } = require('./helpers/load-background.js');

const H = 3600000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tab = (url) => ({ id: Math.random(), url, title: 'T ' + url });
const putWindow = (ff, id, tabs) => ff.wins.set(id, { id, tabs: tabs.map((t) => ({ windowId: id, ...t })) });
const ask = (ff, msg) => ff.page.runtime.sendMessage(msg);
const health = async (ff) => (await ask(ff, { type: 'lsr-snap-list' })).health;
const QUOTA = 'QuotaExceededError: The quota has been exceeded.';

/** Run `fn` with a clock the test controls (the background script reads Date.now). */
async function withClock(start, fn) {
  const real = Date.now;
  let t = start;
  Date.now = () => t;
  try { await fn({ advance: (ms) => { t += ms; }, now: () => t }); } finally { Date.now = real; }
}

test('shows the last snapshot, and whether the open windows have changed since', async () => {
  const { ff, bg } = await loadBackground();
  assert.deepEqual(await health(ff), { last: null, changedSince: null, error: null, warning: null });
  assert.equal(ff.buttonTitle(), 'Tab Nap\nNo snapshot yet', 'the tooltip says so from the start');

  putWindow(ff, 1, [tab('https://a.example/1'), tab('https://a.example/2')]);
  putWindow(ff, 2, [tab('https://b.example/1')]);
  await bg.takeSnapshot(true);
  const h = await health(ff);
  assert.deepEqual([h.last.windowCount, h.last.tabCount, h.changedSince], [2, 3, false]);
  assert.ok(Math.abs(h.last.time - Date.now()) < 5000);
  assert.match(ff.buttonTitle(), /^Tab Nap\nLast snapshot: .+ \(2 windows, 3 tabs\)$/);

  ff.wins.get(1).tabs.push({ windowId: 1, ...tab('https://a.example/3') });
  assert.equal((await health(ff)).changedSince, true, 'a new tab means the snapshot is out of date');

  ff.wins.delete(1);
  ff.wins.delete(2);
  assert.equal((await health(ff)).changedSince, null, 'nothing open to compare');
});

test('a closed-window archive entry is not "the last snapshot"', async () => {
  const { ff, bg } = await loadBackground();
  ff.setClosed([{ lastModified: Date.now() - 5000, window: { tabs: [{ url: 'https://closed.example/1', title: 'C' }] } }]);
  await bg.archiveClosedWindows();
  assert.equal((await ask(ff, { type: 'lsr-snap-list' })).items.length, 1);
  assert.equal((await health(ff)).last, null);
});

test('a failed write is kept and described in plain words, shown in the tooltip, and retrying after a fix clears it', async () => {
  const { ff, bg } = await loadBackground();
  putWindow(ff, 1, [tab('https://a.example/1')]);
  await bg.takeSnapshot(true);
  const before = ff.writes.length;

  ff.breakStorage(QUOTA);
  ff.wins.get(1).tabs.push({ windowId: 1, ...tab('https://a.example/2') }); // something new to save
  await assert.rejects(bg.takeSnapshot(true), /quota/);

  const h = await health(ff);
  assert.equal(h.error.what, 'snapshot');
  assert.equal(h.error.message, 'Tab Nap could not save a snapshot because the storage Firefox gives it, or the disk, is full. Your open windows are not being backed up until this works.');
  assert.equal(h.error.detail, QUOTA);
  assert.ok(Math.abs(h.error.time - Date.now()) < 5000);
  assert.equal(h.last.tabCount, 1, 'the earlier snapshot is still the last good one');
  assert.equal(h.changedSince, true);
  assert.equal(ff.buttonTitle().split('\n')[1], 'Snapshot problem: could not save. Open Tab Nap to retry.');
  assert.equal(ff.writes.length, before, 'nothing was written while storage was broken');

  // The person clicks "Save a snapshot now" while it is still broken: told plainly, not with a stack trace.
  const manual = await ask(ff, { type: 'lsr-snap-now' });
  assert.deepEqual(manual, { ok: false, error: h.error.message });

  // The timer fails the same way and does not make things worse or hide the problem.
  ff.fireAlarm('lsr-snapshot');
  await sleep(30);
  assert.equal((await health(ff)).error.what, 'snapshot');

  // Retry after the problem is fixed.
  ff.fixStorage();
  assert.deepEqual(await ask(ff, { type: 'lsr-snap-now' }), { ok: true, saved: true });
  const after = await health(ff);
  assert.equal(after.error, null, 'a success clears it');
  assert.equal(after.last.tabCount, 2);
  assert.match(ff.buttonTitle(), /^Tab Nap\nLast snapshot: .+ \(1 window, 2 tabs\)$/);
});

test('any other write error is reported too, without claiming the disk is full', async () => {
  const { ff, bg } = await loadBackground();
  putWindow(ff, 1, [tab('https://a.example/1')]);
  ff.breakStorage('disk I/O error');
  await assert.rejects(bg.takeSnapshot(true));
  const { error } = await health(ff);
  assert.match(error.message, /because Firefox refused to write to its storage\./);
  assert.equal(error.detail, 'disk I/O error');
});

test('a failed closed-window archive is kept apart from snapshot failures, and cleared only by an archive that works', async () => {
  const { ff, bg } = await loadBackground();
  putWindow(ff, 1, [tab('https://a.example/1')]);
  ff.setClosed([{ lastModified: Date.now() - 5000, window: { tabs: [{ url: 'https://closed.example/1', title: 'C' }] } }]);
  ff.breakStorage(QUOTA);
  await assert.rejects(bg.archiveClosedWindows());
  const { error } = await health(ff);
  assert.equal(error.what, 'archive');
  assert.match(error.message, /^Tab Nap could not archive a window you closed because .* is full\. Windows you close are not being kept until this works\.$/);
  assert.match(ff.buttonTitle(), /could not archive a closed window/);

  ff.fixStorage();
  await bg.takeSnapshot(true); // a snapshot working says nothing about the archive
  assert.equal((await health(ff)).error.what, 'archive');
  await bg.archiveClosedWindows();
  assert.equal((await health(ff)).error, null);
});

test('warns when snapshots are off, and when none has been saved or checked for a day', async () => {
  await withClock(1800000000000, async (clock) => {
    const { ff, bg } = await loadBackground();
    putWindow(ff, 1, [tab('https://a.example/1')]);
    assert.equal((await health(ff)).warning, null, 'just started');

    clock.advance(23 * H);
    assert.equal((await health(ff)).warning, null);
    clock.advance(2 * H);
    assert.equal((await health(ff)).warning, 'stale', 'on, but nothing checked for over a day');
    await bg.takeSnapshot(true);
    assert.equal((await health(ff)).warning, null, 'a snapshot clears it');
    assert.doesNotMatch(ff.buttonTitle(), /over a day/);

    // Days pass with the same windows open. The timer keeps checking and finds nothing new: still healthy.
    for (let day = 0; day < 3; day++) {
      clock.advance(23 * H);
      assert.equal(await bg.takeSnapshot(false), null, 'nothing changed, so nothing is saved');
      clock.advance(H);
    }
    assert.equal((await health(ff)).warning, null, 'unchanged windows are not a reason to warn');

    // If the timer stops, it does warn.
    clock.advance(25 * H);
    assert.equal((await health(ff)).warning, 'stale');
    await bg.takeSnapshot(true);

    // Switched off.
    const off = await ask(ff, { type: 'lsr-settings-set', settings: { snapshots: false, intervalMin: 5 } });
    assert.equal(off.ok, true);
    assert.equal((await health(ff)).warning, 'off');
    assert.match(ff.buttonTitle(), /\nAutomatic snapshots are off$/);
    await ask(ff, { type: 'lsr-settings-set', settings: { snapshots: true, intervalMin: 5 } });
    assert.equal((await health(ff)).warning, null);
  });
});

test('the tooltip says when snapshots have not been checked for over a day', async () => {
  await withClock(1800000000000, async (clock) => {
    const { ff, bg } = await loadBackground();
    putWindow(ff, 1, [tab('https://a.example/1')]);
    await bg.takeSnapshot(true);
    clock.advance(26 * H);
    await ask(ff, { type: 'lsr-snap-delete', id: 'nothing-with-this-id' }); // any action refreshes the tooltip
    assert.match(ff.buttonTitle(), /\nNo snapshot has been checked for over a day$/);
  });
});

test('when the stored snapshots cannot be read at all, the tooltip says paused', async () => {
  const { ff } = await loadBackground({ storage: { lsr_snapshots: { schema: 2, items: [] } } });
  assert.equal(ff.buttonTitle(), 'Tab Nap\nNo snapshot yet\nSnapshots are paused');
  const h = await health(ff);
  assert.equal(h.warning, null, 'paused has its own message');
  assert.equal(h.last, null);
});
