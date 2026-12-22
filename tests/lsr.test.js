'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const LSR = require('../extension/lib/lsr.js');

const fx = (name) => new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', name)));
const enc = (s) => new TextEncoder().encode(s);

test('decodes a .jsonlz4 written by the reference lz4 encoder', () => {
  const bytes = fx('recovery.jsonlz4');
  assert.ok(LSR.isMozLz4(bytes));
  const text = new TextDecoder().decode(LSR.decompressMozLz4(bytes));
  assert.deepEqual(JSON.parse(text), JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'recovery.json'), 'utf8')));
});

test('lz4 handles overlapping matches (run-length style copies)', () => {
  // literal "a", then a match of length 9 at offset 1 => ten a's
  const block = [0x15, 0x61, 0x01, 0x00];
  const bytes = new Uint8Array([0x6d, 0x6f, 0x7a, 0x4c, 0x7a, 0x34, 0x30, 0, 10, 0, 0, 0, ...block]);
  assert.equal(new TextDecoder().decode(LSR.decompressMozLz4(bytes)), 'aaaaaaaaaa');
});

test('damaged lz4 data gives a clear error instead of garbage', () => {
  const bytes = fx('recovery.jsonlz4').slice(0, 200);
  assert.throws(() => LSR.parseFile(bytes), /damaged or truncated/);
});

test('Firefox session file: open and closed windows, tab details', () => {
  for (const name of ['recovery.jsonlz4', 'recovery.json']) {
    const { groups } = LSR.parseFile(fx(name));
    assert.deepEqual(groups.map((g) => g.label),
      ['Open window 1', 'Recently closed tabs from Open window 1', 'Closed window 1', 'Closed window 2'], name);
    assert.deepEqual(groups.map((g) => g.kind), ['open', 'closedTabs', 'closed', 'closed']);

    const [open, closedTabs, big, tiny] = groups;
    assert.deepEqual(closedTabs.tabs.map((t) => [t.url, t.title]), [['https://recently.closed/', 'Closed tab title']],
      'the title falls back to the one stored beside the closed tab');
    // 4 tabs: pinned, history tab (index 2 => middle entry), about:support, never-loaded tab
    assert.equal(open.tabs.length, 4);
    assert.equal(open.tabs[0].pinned, true);
    assert.equal(open.tabs[1].url, 'https://a.example/two?x=1&y=2');
    assert.equal(open.tabs[1].title, 'Two & more');
    assert.equal(open.tabs[1].active, true, '`selected` is 1-based');
    assert.equal(open.tabs[3].url, 'https://typed.example/never-loaded');

    assert.equal(big.tabs.length, 61);
    assert.equal(big.note, 'Big closed window');
    assert.equal(big.closedAt, 1796716650685);
    assert.equal(big.tabs[39].active, true);
    assert.equal(big.tabs[6].containerId, 1);
    assert.equal(tiny.tabs.length, 1);
  }
});

test('Session History Scrounger HTML: tabs only, history is ignored, closed tabs are a separate group', () => {
  const { groups, via } = LSR.parseFile(fx('scrounger.html'));
  assert.equal(via, 'Session History Scrounger HTML');
  assert.deepEqual(groups.map((g) => [g.label, g.kind, g.tabs.length]), [
    ['Open Window 1', 'open', 3],
    ['Closed Window 1', 'closed', 2],
    ['Recently closed tabs from Closed Window 1', 'closedTabs', 1]
  ]);
  const t = groups[0].tabs;
  assert.equal(t[0].url, 'https://a.example/one?x=1&y=2', 'entities are decoded');
  assert.equal(t[0].title, 'Page One & Friends');
  assert.equal(t[1].containerId, 1);
  const windows = groups.filter((g) => g.kind !== 'closedTabs').flatMap((g) => g.tabs.map((x) => x.url));
  assert.ok(!windows.includes('https://history.example/'), 'back-forward history is not a tab');
  assert.ok(!windows.includes('https://recently.closed/'), 'recently closed tabs stay out of the windows');
  assert.equal(groups[2].tabs[0].url, 'https://recently.closed/');
});

test('export to JSON and HTML, then read them back', () => {
  const { groups } = LSR.parseFile(fx('recovery.jsonlz4'));
  groups[0].tabs[0].title = 'Nasty </script><b>"title"</b> & more';

  for (const [make, kind] of [[LSR.toJson, 'Tab Nap JSON'], [LSR.toHtml, 'Tab Nap HTML']]) {
    const text = make(groups);
    const back = LSR.parseFile(enc(text));
    assert.equal(back.via, kind);
    assert.equal(back.groups.length, groups.length);
    back.groups.forEach((g, i) => {
      assert.equal(g.label, groups[i].label);
      assert.equal(g.kind, groups[i].kind);
      assert.equal(g.closedAt, groups[i].closedAt);
      assert.deepEqual(g.tabs.map((t) => [t.url, t.title, t.pinned, t.active]),
        groups[i].tabs.map((t) => [t.url, t.title, t.pinned, t.active]));
    });
  }
  const html = LSR.toHtml(groups);
  assert.ok(!html.includes('</script><b>'), 'titles cannot break out of the embedded data block');
});

test('plain list of addresses', () => {
  const { groups } = LSR.parseFile(enc('hello\nhttps://one.example/a\nsee http://two.example/b, ok\n'));
  assert.deepEqual(groups[0].tabs.map((t) => t.url), ['https://one.example/a', 'http://two.example/b,']);
});

test('files with nothing usable are rejected', () => {
  assert.throws(() => LSR.parseFile(enc('just words')), /No windows or tabs/);
  assert.throws(() => LSR.parseFile(enc('{"windows": []}')), /No windows or tabs/);
  assert.throws(() => LSR.parseFile(enc('{ broken json')), /could not be read/);
});

test('which addresses can an extension open', () => {
  assert.deepEqual(LSR.prepareUrl('https://a.example/x?y=1'), { ok: true, url: 'https://a.example/x?y=1' });
  assert.deepEqual(LSR.prepareUrl('about:reader?url=https%3A%2F%2Fr.example%2Fp'), { ok: true, url: 'https://r.example/p' });
  assert.match(LSR.prepareUrl('about:support').reason, /about:/);
  assert.match(LSR.prepareUrl('file:///etc/hosts').reason, /file:/);
  assert.match(LSR.prepareUrl('data:text/html,hi').reason, /data:/);
  assert.match(LSR.prepareUrl('about:newtab').reason, /blank/);
  assert.match(LSR.prepareUrl('example.com').reason, /no scheme/);
  assert.equal(LSR.prepareUrl('').ok, false);
});

test('last-used times are kept and survive an export round trip', () => {
  const { groups } = LSR.parseFile(fx('recovery.jsonlz4'));
  const big = groups.find((g) => g.label === 'Closed window 1');
  assert.equal(big.tabs[0].lastAccessed, 1796716000000 - 3 * 86400000);
  assert.equal(groups[0].tabs[0].lastAccessed, undefined);
  const back = LSR.parseFile(enc(LSR.toJson(groups))).groups.find((g) => g.label === 'Closed window 1');
  assert.equal(back.tabs[0].lastAccessed, big.tabs[0].lastAccessed);
});

test('tabMatches: every word must match, and age filters need a last-used time', () => {
  const NOW = 1000 * 86400000;
  const tab = { url: 'https://docs.example/Guide', title: 'Lazy Loading Guide', lastAccessed: NOW - 2 * 86400000 };
  assert.ok(LSR.tabMatches(tab, '', 'any', NOW));
  assert.ok(LSR.tabMatches(tab, 'lazy GUIDE', 'any', NOW), 'case-insensitive, words in any order');
  assert.ok(LSR.tabMatches(tab, 'docs.example', 'any', NOW), 'addresses are searched too');
  assert.ok(!LSR.tabMatches(tab, 'lazy missing', 'any', NOW), 'all words are required');
  assert.ok(LSR.tabMatches(tab, '', 'week', NOW));
  assert.ok(!LSR.tabMatches(tab, '', 'day', NOW));
  assert.ok(!LSR.tabMatches(tab, '', 'older', NOW));
  assert.ok(LSR.tabMatches({ url: 'u', lastAccessed: NOW - 200 * 86400000 }, '', 'older', NOW));
  assert.ok(!LSR.tabMatches({ url: 'https://no-time.example/' }, '', 'week', NOW), 'unknown age never matches an age filter');
  assert.ok(LSR.tabMatches({ url: 'https://no-time.example/' }, 'no-time', 'any', NOW));
});

test('signature changes when tabs change and ignores titles', () => {
  const a = [{ tabs: [{ url: 'https://a.example/' }, { url: 'https://b.example/' }] }];
  const same = [{ tabs: [{ url: 'https://a.example/', title: 'new title' }, { url: 'https://b.example/' }] }];
  const moved = [{ tabs: [{ url: 'https://b.example/' }, { url: 'https://a.example/' }] }];
  const split = [{ tabs: [{ url: 'https://a.example/' }] }, { tabs: [{ url: 'https://b.example/' }] }];
  assert.equal(LSR.signature(a), LSR.signature(same));
  assert.notEqual(LSR.signature(a), LSR.signature(moved));
  assert.notEqual(LSR.signature(a), LSR.signature(split), 'which window a tab is in matters');
});

test('pruneSnapshots thins automatic snapshots like backups and caps archived windows', () => {
  const H = 3600000;
  const D = 24 * H;
  const NOW = 100 * D + 5 * H; // 05:00 on some day
  const snap = (agoMs, tabCount, source = 'auto') => ({ id: source + agoMs + '-' + tabCount, time: NOW - agoMs, tabCount, source });

  const list = [
    snap(1 * 60000, 10), snap(20 * 60000, 12), snap(50 * 60000, 12),     // last hour: all kept
    snap(70 * 60000, 5), snap(80 * 60000, 40), snap(90 * 60000, 8),      // the same hour: only the fullest
    snap(5 * H + 10 * 60000, 3),                                          // a different hour: kept
    snap(3 * D, 20), snap(3 * D + 2 * H, 9),                              // same day (3 days back): fullest
    snap(20 * D, 99),                                                     // older than two weeks: dropped
    snap(1 * H, 7, 'closed'), snap(70 * D, 7, 'closed')                   // closed windows: 70 days old is dropped
  ];
  const kept = LSR.pruneSnapshots(list, NOW);
  const ids = kept.map((s) => s.id);
  assert.ok(ids.includes(list[0].id) && ids.includes(list[1].id) && ids.includes(list[2].id), 'recent ones all stay');
  const hourOfBig = [list[3], list[4], list[5]];
  assert.deepEqual(hourOfBig.filter((s) => ids.includes(s.id)).map((s) => s.tabCount), [40], 'fullest of that hour');
  assert.ok(ids.includes(list[6].id));
  assert.deepEqual([list[7], list[8]].filter((s) => ids.includes(s.id)).map((s) => s.tabCount), [20]);
  assert.ok(!ids.includes(list[9].id), 'older than 14 days');
  assert.ok(ids.includes(list[10].id) && !ids.includes(list[11].id));
  assert.deepEqual(kept.map((s) => s.time), kept.map((s) => s.time).sort((a, b) => b - a), 'newest first');

  const many = Array.from({ length: 60 }, (_, i) => snap(i * 1000, 3, 'closed'));
  assert.equal(LSR.pruneSnapshots(many, NOW).length, 40, 'archived windows are capped');
});

/* ---------------------------- stored data versions ---------------------------- */

const snapRec = (extra = {}) => ({
  id: 'a1', time: 1000, source: 'auto', tabCount: 1,
  windows: [{ kind: 'open', label: 'Window 1', tabs: [{ url: 'https://a.example/', title: 'A' }] }],
  ...extra
});

test('a record without a schema is version 1; bad and newer versions are told apart', () => {
  assert.equal(LSR.versionOf(snapRec()), 1);
  assert.equal(LSR.versionOf(snapRec({ schema: 1 })), 1);
  assert.equal(LSR.versionOf(snapRec({ schema: 7 })), 7);
  [0, -1, 1.5, '1', null, NaN, true, {}].forEach((bad) => assert.equal(LSR.versionOf(snapRec({ schema: bad })), null, String(bad)));
  [null, 5, 'x', [], undefined].forEach((bad) => assert.equal(LSR.versionOf(bad), null));
});

test('reading tolerates unknown extra fields and hands the record back as it is', () => {
  const rec = snapRec({ schema: 1, addedLater: { a: [1, 2] } });
  rec.windows[0].tabs[0].mood = 'calm';
  const store = LSR.readSnapshotStore([rec]);
  assert.equal(store.items.length, 1);
  assert.equal(store.items[0], rec, 'passed through, not rebuilt, so the extra fields survive a rewrite');
  assert.equal(store.unreadable.length, 0);
});

test('records from a newer version, and damaged ones, are set aside untouched and never dropped', () => {
  const good = snapRec({ id: 'good' });
  const newer = snapRec({ id: 'new', schema: 2, windows: 'a different shape in version 2' });
  const damaged = [snapRec({ id: 'x', windows: undefined }), null, 42, 'text', [1, 2], snapRec({ id: 'y', time: 'soon' }), snapRec({ id: 'z', schema: 'two' })];
  const raw = [good, newer, ...damaged];
  const before = JSON.stringify(raw);
  const store = LSR.readSnapshotStore(raw);
  assert.deepEqual(store.items.map((s) => s.id), ['good']);
  assert.deepEqual(store.unreadable, [newer, ...damaged], 'in their stored order');
  assert.equal(JSON.stringify(raw), before, 'reading changes nothing');
  const out = LSR.assembleSnapshots(store.items, store.unreadable, 1000);
  assert.deepEqual(out, [good, newer, ...damaged], 'the readable ones, then the rest exactly as they were');
});

test('a stored value that is not a list is a container we do not recognise; nothing stored yet is fine', () => {
  assert.deepEqual(LSR.readSnapshotStore(undefined), { recognised: true, items: [], unreadable: [] });
  [{}, { schema: 2, items: [] }, 'x', 7, null, true].forEach((v) => {
    assert.equal(LSR.readSnapshotStore(v).recognised, false, JSON.stringify(v));
  });
});

test('adding version 2 works as described: migrations run in order, and a failing one leaves the record alone', () => {
  const opts = {
    current: 2,
    migrations: { 1: (r) => Object.assign(r, { schema: 2, label: 'migrated' }) }, // scribbles on its argument, which is a copy
    shapeOk: (s) => typeof s.label === 'string'
  };
  const v1 = snapRec();
  const before = JSON.stringify(v1);
  const up = LSR.upgradeRecord(v1, 'snapshot', opts);
  assert.equal(up.ok, true);
  assert.equal(up.record.schema, 2);
  assert.equal(up.record.label, 'migrated');
  assert.equal(JSON.stringify(v1), before, 'the stored original is never modified');

  assert.equal(LSR.upgradeRecord({ schema: 2, label: 'x' }, 'snapshot', opts).ok, true, 'already current');
  assert.deepEqual(LSR.upgradeRecord({ schema: 3 }, 'snapshot', opts), { ok: false, reason: 'newer' });

  const throwing = { ...opts, migrations: { 1: (r) => { r.id = 'scribble'; throw new Error('boom'); } } };
  assert.deepEqual(LSR.upgradeRecord(v1, 'snapshot', throwing), { ok: false, reason: 'invalid' });
  assert.equal(JSON.stringify(v1), before, 'even a migration that fails halfway leaves the original alone');

  const forgetful = { ...opts, migrations: { 1: (r) => r } }; // forgot to stamp the new version
  assert.equal(LSR.upgradeRecord(v1, 'snapshot', forgetful).ok, false);
  const wrongShape = { ...opts, shapeOk: () => false };
  assert.equal(LSR.upgradeRecord(v1, 'snapshot', wrongShape).ok, false);
  assert.equal(LSR.upgradeRecord(v1, 'snapshot', { ...opts, migrations: {} }).ok, false, 'no step for this version');

  const store = LSR.readSnapshotStore([v1, { schema: 3, id: 'later' }], opts);
  assert.equal(store.items.length, 1);
  assert.equal(store.unreadable.length, 1);
});

test('stored settings: unknown fields survive a change, and newer or damaged settings are never overwritten', () => {
  assert.deepEqual(LSR.readSettings(undefined), { state: 'absent', settings: { snapshots: true, intervalMin: 5 }, stored: {} });

  const v1 = LSR.readSettings({ snapshots: false, intervalMin: 30 }); // written before versions existed
  assert.equal(v1.state, 'ok');
  assert.deepEqual(v1.settings, { snapshots: false, intervalMin: 30 });

  const withExtra = { schema: 1, snapshots: true, intervalMin: 5, addedLater: { x: 1 } };
  assert.deepEqual(LSR.mergeSettings(LSR.readSettings(withExtra).stored, { snapshots: false, intervalMin: 15, ignored: 1 }),
    { schema: 1, snapshots: false, intervalMin: 15, addedLater: { x: 1 } });
  assert.deepEqual(LSR.mergeSettings({}, { snapshots: true, intervalMin: 10 }), { schema: 1, snapshots: true, intervalMin: 10 }, 'new settings carry the schema');

  const newer = LSR.readSettings({ schema: 2, snapshots: false, intervalSeconds: 90 });
  assert.deepEqual([newer.state, newer.reason, newer.stored], ['unreadable', 'newer', null]);
  assert.deepEqual(newer.settings, { snapshots: true, intervalMin: 5 }, 'defaults are shown, never the newer version\'s values taken as ours');
  ['text', [], null, 7, { schema: 'two' }, { schema: 0 }].forEach((bad) => {
    assert.equal(LSR.readSettings(bad).state, 'unreadable', JSON.stringify(bad));
  });
});

test('pruneSnapshots never drops a record it does not understand, however old', () => {
  const NOW = 1796716000000;
  const DAY = 86400000;
  const odd = [
    { id: 'o1', source: 'imported', time: NOW - 400 * DAY, tabCount: 3, windows: [] }, // a source it has no rule for
    { id: 'o2', source: 'auto', tabCount: 3, windows: [] },                            // no time
    { id: 'o3', source: 'closed', time: 'long ago', tabCount: 1, windows: [] },        // a time that is not a number
    { id: 'o4', source: 'auto', time: NOW - 400 * DAY, windows: [] },                  // no tab count
    null, 7, 'text', { schema: 2, whatever: true }
  ];
  const ordinary = { id: 'ordinary', source: 'auto', time: NOW - 400 * DAY, tabCount: 1, windows: [] };
  const fresh = { id: 'fresh', source: 'auto', time: NOW - 1000, tabCount: 1, windows: [] };
  const kept = LSR.pruneSnapshots([ordinary, ...odd.slice(0, 4), fresh, ...odd.slice(4)], NOW);
  assert.ok(!kept.includes(ordinary), 'an ordinary old record is still thinned away');
  assert.deepEqual(kept, [fresh, ...odd], 'what it understands first, then everything else as it was');
});

/* ---------------------------- snapshot health ---------------------------- */

test('the stale-snapshot warning: off is reported, a fresh start and a quiet-but-checked session are not', () => {
  const H = 3600000;
  const base = { enabled: true, paused: false, lastCheck: null, startedAt: 1000 * H, now: 1000 * H };
  assert.equal(LSR.snapshotWarning({ ...base, enabled: false }), 'off');
  assert.equal(LSR.snapshotWarning({ ...base, enabled: false, paused: true }), 'off', 'off is still off');
  assert.equal(LSR.snapshotWarning(base), null, 'a session that has just started is not stale');
  assert.equal(LSR.snapshotWarning({ ...base, now: base.now + 23 * H }), null);
  assert.equal(LSR.snapshotWarning({ ...base, now: base.now + 25 * H }), 'stale', 'running for over a day without one successful check');
  assert.equal(LSR.snapshotWarning({ ...base, now: base.now + 25 * H, paused: true }), null, 'paused has its own message');
  // The windows may not have changed for days. Checking and finding nothing new still counts.
  assert.equal(LSR.snapshotWarning({ ...base, lastCheck: base.now + 24 * H, now: base.now + 25 * H }), null);
  assert.equal(LSR.snapshotWarning({ ...base, lastCheck: base.now + 24 * H, now: base.now + 49 * H }), 'stale');
  // An old check from a previous run of Firefox does not count against a session that has only just started.
  assert.equal(LSR.snapshotWarning({ ...base, lastCheck: base.now - 90 * H }), null);
});

test('a storage error is put in plain words, with Firefox\'s own words kept apart', () => {
  const full = LSR.describeStorageError(new Error('QuotaExceededError: The quota has been exceeded.'), 'snapshot');
  assert.match(full.message, /^Tab Nap could not save a snapshot because the storage Firefox gives it, or the disk, is full\. Your open windows are not being backed up until this works\.$/);
  assert.equal(full.detail, 'QuotaExceededError: The quota has been exceeded.');

  const other = LSR.describeStorageError(new Error('disk I/O error'), 'snapshot');
  assert.match(other.message, /because Firefox refused to write to its storage\./);
  assert.ok(!/full/.test(other.message));

  const archive = LSR.describeStorageError('NS_ERROR_FILE_NO_DEVICE_SPACE', 'archive');
  assert.match(archive.message, /^Tab Nap could not archive a window you closed because .* is full\. Windows you close are not being kept until this works\.$/);
  assert.equal(archive.detail, 'NS_ERROR_FILE_NO_DEVICE_SPACE');

  assert.equal(LSR.describeStorageError(null, 'snapshot').detail, 'unknown error');
  assert.equal(LSR.describeStorageError(new Error('x'.repeat(500)), 'snapshot').detail.length, 200);
});

test('the toolbar tooltip shows the last snapshot, or what is wrong', () => {
  const last = { time: Date.UTC(2026, 11, 20, 14, 5), windowCount: 2, tabCount: 14 };
  const when = new Date(last.time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  assert.equal(LSR.tooltipText({ last: null, error: null, warning: null, paused: false }), 'Tab Nap\nNo snapshot yet');
  assert.equal(LSR.tooltipText({ last, error: null, warning: null, paused: false }), 'Tab Nap\nLast snapshot: ' + when + ' (2 windows, 14 tabs)');
  assert.match(LSR.tooltipText({ last: { ...last, windowCount: 1, tabCount: 1 } }), /\(1 window, 1 tab\)$/);
  assert.equal(LSR.tooltipText({ last, error: { what: 'snapshot' }, warning: null, paused: false }).split('\n')[1],
    'Snapshot problem: could not save. Open Tab Nap to retry.');
  assert.match(LSR.tooltipText({ last, error: { what: 'archive' } }), /could not archive a closed window/);
  assert.match(LSR.tooltipText({ last, warning: 'off' }), /\nAutomatic snapshots are off$/);
  assert.match(LSR.tooltipText({ last, warning: 'stale' }), /\nNo snapshot has been checked for over a day$/);
  assert.match(LSR.tooltipText({ last, paused: true, warning: 'stale' }), /\nSnapshots are paused$/);
});
