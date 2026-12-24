/*
 * Tab Nap: what the Recover view offers.
 *
 * Pure: it is given what is open, Firefox's recently closed windows and tabs, and the stored
 * snapshots, and returns what could be brought back, newest first. Every tab handed in must already
 * be one an extension can open.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Recover = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // A window from a snapshot is offered when at least this share of its tabs is not open. Below it,
  // the window is still there and only some pages have changed.
  const LOST_SHARE = 0.5;
  // A window is taken to be an older version of one already offered when more than this share of
  // what it would bring back is in the newer entry.
  const SAME_SHARE = 0.5;
  // After a start, the toolbar button gets a hint when fewer than this share of the last snapshot's
  // tabs are open, and only for a session of at least this many tabs.
  const HINT_SHARE = 1 / 3;
  const HINT_MIN_TABS = 6;

  /** Does a start with `open` tabs, after a session of `saved`, look like one that lost them? */
  function looksLost(saved, open) {
    return saved >= HINT_MIN_TABS && open < saved * HINT_SHARE;
  }

  /** Windows with the same addresses have the same key. */
  function keyOf(tabs) {
    return Array.from(new Set(tabs.map(function (t) { return t.url; }))).sort().join('\n');
  }

  /**
   * Firefox reports neither pins nor the active tab for a closed window, so both are taken from the
   * newest snapshot of a window with the same addresses, where there is one.
   */
  function withSavedMarks(tabs, saved) {
    if (!saved) return tabs;
    return tabs.map(function (t) {
      const known = saved.get(t.url);
      if (!known || (!known.pinned && !known.active)) return t;
      const copy = Object.assign({}, t);
      if (known.pinned) copy.pinned = true;
      if (known.active) copy.active = true;
      return copy;
    });
  }

  /**
   * input: { open: Set of addresses, closedWindows: [{ time, tabs }], closedTabs: [{ time, tab }],
   *          snapshots: stored records ({ source: 'auto' | 'closed', time, windows }) }
   * Returns [{ kind: 'closed' | 'snapshot' | 'tabs', time, tabCount, windows: [{ tabs }] }].
   */
  function recoverable(input) {
    const open = input.open || new Set();
    const entries = [];
    (input.closedWindows || []).forEach(function (w) {
      entries.push({ kind: 'closed', time: w.time, windows: [{ tabs: w.tabs }] });
    });
    (input.snapshots || []).forEach(function (s) {
      entries.push({ kind: s.source === 'closed' ? 'closed' : 'snapshot', time: s.time, windows: s.windows });
    });
    const closedTabs = input.closedTabs || [];
    if (closedTabs.length) {
      entries.push({
        kind: 'tabs',
        time: Math.max.apply(null, closedTabs.map(function (c) { return c.time; })),
        windows: [{ tabs: closedTabs.map(function (c) { return c.tab; }) }]
      });
    }
    // Newest first; at the same moment a closed window says more than a snapshot.
    entries.sort(function (a, b) { return b.time - a.time || (a.kind === 'closed' ? -1 : 0) - (b.kind === 'closed' ? -1 : 0); });

    const marks = new Map(); // key of a snapshot's window -> its tabs by address
    entries.forEach(function (entry) {
      if (entry.kind !== 'snapshot') return;
      entry.windows.forEach(function (w) {
        const key = keyOf(w.tabs);
        if (!marks.has(key)) marks.set(key, new Map(w.tabs.map(function (t) { return [t.url, t]; })));
      });
    });

    const offered = new Set(); // addresses in the windows of newer entries
    const out = [];
    entries.forEach(function (entry) {
      const windows = [];
      entry.windows.forEach(function (w) {
        const seen = new Set();
        const given = entry.kind === 'closed' ? withSavedMarks(w.tabs, marks.get(keyOf(w.tabs))) : w.tabs;
        const tabs = given.filter(function (t) {
          if (seen.has(t.url)) return false;
          seen.add(t.url);
          return true;
        });
        let missing = tabs.filter(function (t) { return !open.has(t.url); });
        if (entry.kind === 'tabs') {
          // Single tabs: only those no newer window brings back. They hide nothing themselves.
          missing = missing.filter(function (t) { return !offered.has(t.url); });
        } else {
          if (entry.kind === 'snapshot' && missing.length < tabs.length * LOST_SHARE) return;
          const known = missing.filter(function (t) { return offered.has(t.url); }).length;
          if (known > missing.length * SAME_SHARE) return;
          missing.forEach(function (t) { offered.add(t.url); });
        }
        if (missing.length) windows.push({ tabs: missing });
      });
      if (!windows.length) return;
      out.push({
        kind: entry.kind,
        time: entry.time,
        tabCount: windows.reduce(function (n, w) { return n + w.tabs.length; }, 0),
        windows: windows
      });
    });
    return out;
  }

  return { recoverable: recoverable, looksLost: looksLost, LOST_SHARE: LOST_SHARE, HINT_SHARE: HINT_SHARE, HINT_MIN_TABS: HINT_MIN_TABS };
});
