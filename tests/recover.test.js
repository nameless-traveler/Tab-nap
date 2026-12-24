'use strict';
// T-10: what the Recover view offers, from recently closed items, the archive and snapshots.
const test = require('node:test');
const assert = require('node:assert/strict');
const { recoverable, LOST_SHARE } = require('../extension/lib/recover.js');

const tabs = (...names) => names.map((n) => ({ url: `https://a.example/${n}`, title: n }));
const win = (...names) => ({ tabs: tabs(...names) });
const snapshot = (time, ...windows) => ({ source: 'auto', time, windows });
const archived = (time, w) => ({ source: 'closed', time, windows: [w] });
const open = (...names) => new Set(tabs(...names).map((t) => t.url));
/** "kind@time: names of each window" for every entry, in order. */
const shape = (list) => list.map((e) => `${e.kind}@${e.time}: ` + e.windows.map((w) => w.tabs.map((t) => t.title).join(' ')).join(' | '));

test('empty sources offer nothing', () => {
  assert.deepEqual(recoverable({}), []);
  assert.deepEqual(recoverable({ open: open('a'), closedWindows: [], closedTabs: [], snapshots: [] }), []);
});

test('the newest comes first, whichever source it is from', () => {
  const list = recoverable({
    closedWindows: [{ time: 20, tabs: tabs('b') }],
    closedTabs: [{ time: 40, tab: tabs('d')[0] }],
    snapshots: [snapshot(30, win('c')), archived(10, win('a'))]
  });
  assert.deepEqual(shape(list), ['tabs@40: d', 'snapshot@30: c', 'closed@20: b', 'closed@10: a']);
  assert.deepEqual(list.map((e) => e.tabCount), [1, 1, 1, 1]);
});

test('what is already open is left out, and so is a window with nothing left', () => {
  const list = recoverable({ open: open('a', 'b', 'd'), closedWindows: [{ time: 2, tabs: tabs('a', 'c') }, { time: 1, tabs: tabs('b', 'd') }] });
  assert.deepEqual(shape(list), ['closed@2: c']);
});

test('a window in several sources is offered once, at its newest', () => {
  const list = recoverable({
    closedWindows: [{ time: 30, tabs: tabs('a', 'b') }],
    snapshots: [archived(29, win('a', 'b')), snapshot(20, win('a', 'b'), win('x'))]
  });
  assert.deepEqual(shape(list), ['closed@30: a b', 'snapshot@20: x']);
});

test('an older version of a window already offered is left out; a window that shares little is not', () => {
  const list = recoverable({
    closedWindows: [{ time: 30, tabs: tabs('a', 'b', 'c') }],
    snapshots: [snapshot(20, win('a', 'b', 'old'), win('a', 'y'))]
  });
  assert.deepEqual(shape(list), ['closed@30: a b c', 'snapshot@20: a y']);
});

test('a snapshot window counts as lost only when enough of it is gone', () => {
  assert.equal(LOST_SHARE, 0.5);
  // One page navigated away from in a window that is still open is not a lost window.
  assert.deepEqual(recoverable({ open: open('a', 'b'), snapshots: [snapshot(1, win('a', 'b', 'was'))] }), []);
  assert.deepEqual(shape(recoverable({ open: open('a'), snapshots: [snapshot(1, win('a', 'b'))] })), ['snapshot@1: b']);
});

test('closed tabs do not hide the windows that held them, and are not repeated after one', () => {
  const list = recoverable({
    closedTabs: [{ time: 9, tab: tabs('a')[0] }, { time: 8, tab: tabs('z')[0] }],
    closedWindows: [{ time: 5, tabs: tabs('a') }, { time: 10, tabs: tabs('z') }]
  });
  assert.deepEqual(shape(list), ['closed@10: z', 'tabs@9: a', 'closed@5: a']);
});

test('a repeated address within a window is listed once, and pins and the active tab survive', () => {
  const [a, b] = tabs('a', 'b');
  const [entry] = recoverable({ closedWindows: [{ time: 1, tabs: [{ ...a, pinned: true }, { ...b, active: true }, { ...a }] }] });
  assert.deepEqual(entry.windows[0].tabs, [{ ...a, pinned: true }, { ...b, active: true }]);
});

// Firefox reports no pins and no active tab for a closed window (measured; see recover.e2e.js).
test('a closed window takes its pins and active tab from a snapshot of the same tabs', () => {
  const [a, b, c] = tabs('a', 'b', 'c');
  const saved = { tabs: [{ ...a, pinned: true }, b, { ...c, active: true }] };
  const [entry] = recoverable({ closedWindows: [{ time: 20, tabs: [a, b, c] }], snapshots: [snapshot(10, saved)] });
  assert.equal(entry.kind, 'closed');
  assert.deepEqual(entry.windows[0].tabs, [{ ...a, pinned: true }, b, { ...c, active: true }]);
});

test('it takes nothing from a snapshot window that holds other tabs', () => {
  const [a, b] = tabs('a', 'b');
  const [entry] = recoverable({ closedWindows: [{ time: 20, tabs: [a, b] }], snapshots: [snapshot(10, { tabs: [{ ...a, pinned: true }] })] });
  assert.deepEqual(entry.windows[0].tabs, [a, b]);
});
