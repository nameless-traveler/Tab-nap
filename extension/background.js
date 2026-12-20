/*
 * Tab Nap: background page.
 *
 * Does the actual restoring so it keeps going even if the manager tab is
 * closed. For every selected window it:
 *   1. opens a new window containing ONE tab that really loads, then
 *   2. adds all other tabs as "discarded" tabs: they show up in the tab bar
 *      with their title, but Firefox loads nothing and uses almost no memory
 *      until you click them.
 *
 * Needs the global `LSR` from lib/lsr.js (loaded first, see manifest.json).
 */
'use strict';

const MANAGER_PATH = 'manager/manager.html';

function freshState() {
  return {
    running: false,
    finished: false,
    cancelled: false,
    total: 0, // tabs we will try to open
    done: 0, // tabs handled so far (opened or failed)
    windowsTotal: 0,
    windowsDone: 0,
    loaded: 0, // opened normally (loading now)
    waiting: 0, // opened discarded (waiting for a click)
    inContainer: 0, // opened in their original container
    containerFallback: 0, // wanted a container that does not exist, opened in the default one
    skipped: [], // { url, title, group, reason }
    errors: []
  };
}

let state = freshState();
let lastBroadcast = 0;

function snapshot(full) {
  const copy = Object.assign({}, state, { skippedCount: state.skipped.length });
  if (!full) delete copy.skipped;
  return copy;
}

function broadcast(force) {
  const now = Date.now();
  if (!force && now - lastBroadcast < 120) return;
  lastBroadcast = now;
  // Rejects when the manager page is not open; that is fine.
  browser.runtime
    .sendMessage({ type: 'lsr-progress', state: snapshot(state.finished) })
    .catch(function () {});
}

function reasonOf(err) {
  if (typeof err === 'string') return err;
  return (err && err.message) || String(err);
}

function skipTab(tab, group, why) {
  state.skipped.push({ url: tab.url, title: tab.title || '', group: group, reason: reasonOf(why) });
}

function tick() {
  state.done++;
  broadcast(false);
}

/** Which tab of the group loads for real. `loadIndex` counts tabs of the original list. */
function chooseLive(group, loadMode) {
  const tabs = group.tabs;
  if (Number.isInteger(group.loadIndex)) {
    const k = tabs.findIndex(function (t) { return t.i >= group.loadIndex; });
    return k >= 0 ? k : 0;
  }
  if (loadMode === 'first') return 0;
  if (loadMode === 'active') {
    const k = tabs.findIndex(function (t) { return t.active; });
    return k >= 0 ? k : 0;
  }
  return Math.floor(Math.random() * tabs.length);
}

/** Open a tab; if its container is refused, open it in the default container instead. */
async function createTab(props) {
  try {
    const tab = await browser.tabs.create(props);
    if (props.cookieStoreId) state.inContainer++;
    return tab;
  } catch (e) {
    if (!props.cookieStoreId) throw e;
    const plain = Object.assign({}, props);
    delete plain.cookieStoreId;
    const tab = await browser.tabs.create(plain);
    state.containerFallback++;
    return tab;
  }
}

async function createWindow(url, cookieStoreId) {
  if (!cookieStoreId) return browser.windows.create({ url: url });
  try {
    const win = await browser.windows.create({ url: url, cookieStoreId: cookieStoreId });
    state.inContainer++;
    return win;
  } catch (e) {
    const win = await browser.windows.create({ url: url });
    state.containerFallback++;
    return win;
  }
}

async function restoreGroup(group, opts) {
  const tabs = group.tabs;
  const liveK = chooseLive(group, opts.loadMode);
  const inNewWindow = opts.target !== 'current';
  let windowId = inNewWindow ? null : opts.windowId;
  let nextIndex = 0; // current-window mode: where the next tab goes
  let before = 0; // new-window mode: tabs placed left of the live tab so far
  let count = 1; // new-window mode: tabs in the window so far
  let liveCreated = -1;

  if (inNewWindow) {
    // The window must open with one real tab. Try the chosen one first; if
    // Firefox refuses its address, fall through to the next tabs in order.
    for (let n = 0; n < tabs.length; n++) {
      const k = (liveK + n) % tabs.length;
      try {
        const win = await createWindow(tabs[k].url, tabs[k].cookieStoreId);
        windowId = win.id;
        if (tabs[k].pinned) {
          try {
            let tabId = win.tabs && win.tabs[0] && win.tabs[0].id;
            if (tabId == null) {
              const found = await browser.tabs.query({ windowId: windowId });
              tabId = found[0] && found[0].id;
            }
            if (tabId != null) await browser.tabs.update(tabId, { pinned: true });
          } catch (e) {
            /* pinning is cosmetic */
          }
        }
        liveCreated = k;
        state.loaded++;
        tick();
        break;
      } catch (e) {
        tabs[k].dead = true;
        skipTab(tabs[k], group.label, e);
        tick();
      }
    }
    if (liveCreated < 0) throw new Error('Firefox would not open a window for these tabs.');
  } else {
    nextIndex = (await browser.tabs.query({ windowId: windowId })).length;
  }

  for (let k = 0; k < tabs.length; k++) {
    if (state.cancelled) break;
    const t = tabs[k];
    if (t.dead || (inNewWindow && k === liveCreated)) continue;

    const isLive = !inNewWindow && k === liveK;
    const props = {
      windowId: windowId,
      url: t.url,
      active: false,
      index: inNewWindow ? (k < liveCreated ? before : count) : nextIndex
    };
    if (t.cookieStoreId) props.cookieStoreId = t.cookieStoreId;
    if (isLive) {
      if (t.pinned) props.pinned = true;
    } else {
      props.discarded = true; // appears in the tab bar, loads nothing
      if (t.title) props.title = t.title;
    }
    try {
      const made = await createTab(props);
      // Firefox refuses to create a tab that is both pinned and discarded
      // ("Pinned tabs cannot be created and discarded"), but pinning it
      // afterwards works and keeps it discarded.
      if (t.pinned && !isLive) {
        try {
          await browser.tabs.update(made.id, { pinned: true });
        } catch (e) {
          /* pinning is cosmetic */
        }
      }
      if (inNewWindow) {
        count++;
        if (k < liveCreated) before++;
      } else {
        nextIndex++;
      }
      if (isLive) state.loaded++;
      else state.waiting++;
    } catch (e) {
      skipTab(t, group.label, e);
    }
    tick();
  }
}

async function runRestore(groups, options) {
  state = freshState();
  state.running = true;
  const opts = {
    target: options && options.target === 'current' ? 'current' : 'window',
    windowId: options && options.windowId,
    loadMode: options && options.loadMode
  };

  // Addresses that are already open in Firefox (the manager tab does not count).
  let openUrls = null;
  if (options && options.skipOpen) {
    openUrls = new Set();
    try {
      const own = browser.runtime.getURL('');
      (await browser.tabs.query({})).forEach(function (t) {
        if (t.url && t.url.indexOf(own) !== 0) openUrls.add(t.url);
      });
    } catch (e) {
      /* without the list we simply skip nothing */
    }
  }

  const prepared = [];
  for (const g of Array.isArray(groups) ? groups : []) {
    const tabs = [];
    const seen = new Set();
    (Array.isArray(g.tabs) ? g.tabs : []).forEach(function (t, i) {
      const p = LSR.prepareUrl(t && t.url);
      if (!p.ok) {
        skipTab({ url: t && t.url, title: t && t.title }, g.label, p.reason);
      } else if (openUrls && openUrls.has(p.url)) {
        skipTab({ url: p.url, title: t.title }, g.label, 'already open in Firefox');
      } else if (openUrls && seen.has(p.url)) {
        skipTab({ url: p.url, title: t.title }, g.label, 'repeated in the same window');
      } else {
        seen.add(p.url);
        const tab = { i: i, url: p.url, title: t.title || '', pinned: !!t.pinned, active: !!t.active };
        // Firefox refuses a container that no longer exists; createTab then falls back.
        if (options && options.containers && t.containerId > 0) tab.cookieStoreId = 'firefox-container-' + t.containerId;
        tabs.push(tab);
      }
    });
    if (tabs.length) prepared.push({ label: g.label, tabs: tabs, loadIndex: g.loadIndex });
  }
  state.windowsTotal = prepared.length;
  state.total = prepared.reduce(function (n, g) { return n + g.tabs.length; }, 0);
  broadcast(true);

  try {
    for (const g of prepared) {
      if (state.cancelled) break;
      try {
        await restoreGroup(g, opts);
      } catch (e) {
        state.errors.push(g.label + ': ' + reasonOf(e));
      }
      state.windowsDone++;
      broadcast(true);
    }
  } finally {
    state.running = false;
    state.finished = true;
    broadcast(true);
  }
}

/* --------------------------- snapshots --------------------------- */
/*
 * A safety net. Every few minutes the open windows are saved inside the
 * extension's own storage (never sent anywhere), and every window you close
 * is copied there too, because Firefox itself keeps only the last five and, by
 * default, forgets them when it restarts. Private windows are never saved.
 */

const SNAP_KEY = 'lsr_snapshots';
const SETTINGS_KEY = 'lsr_settings';
const ALARM = 'lsr-snapshot';

/*
 * Stored data carries a `schema` number, and data this version cannot read is
 * never deleted or rewritten by anything automatic. The rules, and how to add
 * version 2, are written in lib/lsr.js (see "Stored data: versions").
 */
const PAUSED = {
  container: 'Snapshots are paused. The snapshots saved on this computer are in a format this version of Tab Nap does not recognise, probably because a newer version wrote them. Nothing is saved or changed, so nothing is lost. Update Tab Nap, or use Delete all to erase them and start again.',
  settings: 'Automatic snapshots are paused. Your snapshot settings were saved by a newer version of Tab Nap, which this version cannot read, so it will not guess. Nothing is changed. Update Tab Nap to change them.'
};

let settings = Object.assign({}, LSR.DEFAULT_SETTINGS);
let settingsUnreadable = false; // stored settings are from a newer version (or damaged): automatic snapshots wait
let chain = Promise.resolve(); // storage writes happen one at a time
let archiveTimer = null;
let archiveDelay = 800;

function locked(fn) {
  const run = chain.then(fn);
  chain = run.catch(function () {});
  return run;
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/** What is stored: { recognised, items (readable), unreadable }. See LSR.readSnapshotStore. */
async function loadSnaps() {
  const r = await browser.storage.local.get(SNAP_KEY);
  return LSR.readSnapshotStore(r[SNAP_KEY]);
}

/** Write the readable `items` back with every unreadable entry exactly as it was. Never touches a container it does not recognise. */
async function saveSnaps(store, items) {
  if (!store.recognised) throw new Error(PAUSED.container);
  await browser.storage.local.set({ [SNAP_KEY]: LSR.assembleSnapshots(items, store.unreadable, Date.now()) });
}

/** Why snapshots are paused, or null. A container we do not recognise also blocks manual snapshots; unreadable settings only the automatic ones. */
function pausedFor(store) {
  if (!store.recognised) return { reason: 'container', message: PAUSED.container };
  if (settingsUnreadable) return { reason: 'settings', message: PAUSED.settings };
  return null;
}

/** Reads the stored settings and schedules the timer. It never writes: unreadable settings are left exactly as they are. */
async function applySettings() {
  const r = await browser.storage.local.get(SETTINGS_KEY);
  const read = LSR.readSettings(r[SETTINGS_KEY]);
  settings = read.settings;
  settingsUnreadable = read.state === 'unreadable';
  await browser.alarms.clear(ALARM);
  if (settings.snapshots && !settingsUnreadable) {
    browser.alarms.create(ALARM, { delayInMinutes: 1, periodInMinutes: settings.intervalMin });
  }
}

/*
 * Snapshot health: what the manager and the toolbar tooltip show so that a safety net can be trusted.
 * A failure is kept here, in memory, until the same kind of write succeeds again. It is not written to
 * storage: the failure this exists for (storage or the disk is full) is exactly the one a write would
 * fail on, and a first check after Firefox restarts finds a lasting problem again within a minute.
 */
const health = {
  startedAt: Date.now(),
  lastCheck: null, // when a snapshot last succeeded, or found nothing new to save
  error: null      // { time, what: 'snapshot' | 'archive', message, detail }
};

function clearError(what) {
  if (health.error && health.error.what === what) health.error = null;
}

/** A snapshot succeeded, or found nothing new to save: the safety net is working. */
async function noteCheck() {
  health.lastCheck = Date.now();
  clearError('snapshot');
  await refreshTooltip();
}

async function noteArchived() {
  clearError('archive');
  await refreshTooltip();
}

async function noteFailure(what, err) {
  console.error(err);
  const d = LSR.describeStorageError(err, what);
  health.error = { time: Date.now(), what: what, message: d.message, detail: d.detail };
  await refreshTooltip();
}

/**
 * The newest snapshot of the open windows, whether the open windows still match it, and anything
 * wrong. `withChange` also looks at the open windows, which the tooltip does not need.
 */
async function describeHealth(store, withChange) {
  const lastItem = store.items.find(function (s) { return s.source === 'auto'; }) || null;
  let changedSince = null;
  if (withChange && lastItem) {
    try {
      const windows = await collectOpenWindows();
      const count = countTabs(windows);
      if (count) changedSince = !(lastItem.sig === LSR.signature(windows) && lastItem.tabCount === count);
    } catch (e) {
      changedSince = null;
    }
  }
  return {
    last: lastItem ? { id: lastItem.id, time: lastItem.time, windowCount: lastItem.windows.length, tabCount: lastItem.tabCount } : null,
    changedSince: changedSince,
    error: health.error,
    warning: LSR.snapshotWarning({
      enabled: settings.snapshots, paused: !!pausedFor(store),
      lastCheck: health.lastCheck, startedAt: health.startedAt, now: Date.now()
    })
  };
}

/** Put the last snapshot (and any problem) in the toolbar button's tooltip. Never throws. */
async function refreshTooltip() {
  try {
    const store = await loadSnaps();
    const info = await describeHealth(store, false);
    info.paused = !!pausedFor(store);
    await browser.browserAction.setTitle({ title: LSR.tooltipText(info) });
  } catch (e) {
    console.error(e);
  }
}

function snapTab(t, url) {
  const o = { url: url, title: t.title || '' };
  if (t.pinned) o.pinned = true;
  if (t.active) o.active = true;
  const used = LSR.toMillis(t.lastAccessed);
  if (used) o.lastAccessed = used;
  return o;
}

function countTabs(windows) {
  return windows.reduce(function (n, w) { return n + w.tabs.length; }, 0);
}

async function collectOpenWindows() {
  const own = browser.runtime.getURL('');
  const wins = await browser.windows.getAll({ populate: true, windowTypes: ['normal'] });
  const out = [];
  wins.forEach(function (w) {
    if (w.incognito) return;
    const tabs = [];
    (w.tabs || []).forEach(function (t) {
      if (!t.url || t.url.indexOf(own) === 0) return;
      const p = LSR.prepareUrl(t.url);
      if (p.ok) tabs.push(snapTab(t, p.url));
    });
    if (tabs.length) out.push({ kind: 'open', label: 'Window ' + (out.length + 1), tabs: tabs });
  });
  return out;
}

/** Save the open windows. Returns the new snapshot's id, or null if nothing changed. */
async function takeSnapshot(force) {
  if ((!settings.snapshots || settingsUnreadable) && !force) return null;
  try {
    return await saveOpenWindows();
  } catch (e) {
    await noteFailure('snapshot', e); // kept for the manager and the tooltip, then handed on to the caller
    throw e;
  }
}

async function saveOpenWindows() {
  const windows = await collectOpenWindows();
  const count = countTabs(windows);
  if (!count) {
    await noteCheck();
    return null;
  }
  const sig = LSR.signature(windows);
  return locked(async function () {
    const store = await loadSnaps();
    if (!store.recognised) return null;
    const last = store.items.find(function (s) { return s.source === 'auto'; });
    if (last && last.sig === sig && last.tabCount === count) {
      await noteCheck();
      return null;
    }
    const snap = { schema: LSR.SNAPSHOT_SCHEMA, id: newId(), time: Date.now(), source: 'auto', sig: sig, tabCount: count, windows: windows };
    await saveSnaps(store, [snap].concat(store.items));
    await noteCheck();
    return snap.id;
  });
}

/** Copy the windows Firefox lists as recently closed into our own archive. */
async function archiveClosedWindows() {
  if (!settings.snapshots || settingsUnreadable) return;
  let closed = [];
  try {
    closed = await browser.sessions.getRecentlyClosed({ maxResults: 25 });
  } catch (e) {
    return;
  }
  const items = [];
  closed.forEach(function (s) {
    if (!s.window || !Array.isArray(s.window.tabs)) return;
    const tabs = [];
    s.window.tabs.forEach(function (t) {
      const p = t.url ? LSR.prepareUrl(t.url) : { ok: false };
      if (p.ok) tabs.push(snapTab(t, p.url));
    });
    if (tabs.length) items.push({ time: LSR.toMillis(s.lastModified) || Date.now(), tabs: tabs });
  });
  if (!items.length) return;
  try {
    await archiveItems(items);
  } catch (e) {
    await noteFailure('archive', e);
    throw e;
  }
}

async function archiveItems(items) {
  await locked(async function () {
    const store = await loadSnaps();
    if (!store.recognised) return;
    const list = store.items;
    let added = false;
    items.forEach(function (it) {
      const sig = LSR.signature([{ tabs: it.tabs }]);
      const known = list.some(function (s) { return s.source === 'closed' && s.sig === sig && s.tabCount === it.tabs.length; });
      if (known) return;
      list.push({
        schema: LSR.SNAPSHOT_SCHEMA, id: newId(), time: it.time, source: 'closed', sig: sig, tabCount: it.tabs.length,
        windows: [{ kind: 'closed', label: 'Closed window', tabs: it.tabs }]
      });
      added = true;
    });
    if (added) {
      await saveSnaps(store, list);
      await noteArchived();
    }
  });
}

function describeSnap(s) {
  return { id: s.id, time: s.time, source: s.source, tabCount: s.tabCount, windowCount: s.windows.length };
}

async function handleSnapshotMessage(msg) {
  switch (msg.type) {
    case 'lsr-snap-list': {
      const store = await loadSnaps();
      // `unreadable` counts entries this version cannot read (they are kept untouched and not listed);
      // `paused` says why nothing is being saved, or is null; `health` is the last snapshot, whether the
      // open windows have changed since, the last failure and any warning (see describeHealth).
      return {
        settings: settings,
        items: store.items.map(describeSnap),
        unreadable: store.unreadable.length,
        paused: pausedFor(store),
        health: await describeHealth(store, true)
      };
    }
    case 'lsr-snap-get': {
      const found = (await loadSnaps()).items.find(function (s) { return s.id === msg.id; });
      return found ? { time: found.time, source: found.source, windows: found.windows } : null;
    }
    case 'lsr-snap-delete':
      return locked(async function () {
        const store = await loadSnaps();
        if (!store.recognised) return { ok: false, error: PAUSED.container };
        await saveSnaps(store, store.items.filter(function (s) { return s.id !== msg.id; }));
        await refreshTooltip();
        return { ok: true };
      });
    case 'lsr-snap-clear':
      // The person's own "Delete all" erases everything, including what this version cannot read.
      await locked(function () { return browser.storage.local.set({ [SNAP_KEY]: [] }); });
      await refreshTooltip();
      return { ok: true };
    case 'lsr-snap-now': {
      if (!(await loadSnaps()).recognised) return { ok: false, error: PAUSED.container };
      try {
        return { ok: true, saved: (await takeSnapshot(true)) !== null };
      } catch (e) {
        return { ok: false, error: health.error ? health.error.message : String((e && e.message) || e) }; // already kept in `health`
      }
    }
    case 'lsr-settings-set':
      // Only the settings are touched, and fields this version does not know are kept.
      // Settings written by a newer version are not overwritten.
      return locked(async function () {
        const r = await browser.storage.local.get(SETTINGS_KEY);
        const read = LSR.readSettings(r[SETTINGS_KEY]);
        if (read.state === 'unreadable') return { ok: false, error: PAUSED.settings };
        await browser.storage.local.set({ [SETTINGS_KEY]: LSR.mergeSettings(read.stored, msg.settings) });
        await applySettings();
        await refreshTooltip();
        return { ok: true, settings: settings };
      });
    default:
      return undefined;
  }
}

/* ---------------------------- wiring ---------------------------- */

async function openManager() {
  const url = browser.runtime.getURL(MANAGER_PATH);
  const all = await browser.tabs.query({});
  const existing = all.find(function (t) { return t.url === url; });
  if (existing) {
    await browser.tabs.update(existing.id, { active: true });
    await browser.windows.update(existing.windowId, { focused: true });
  } else {
    await browser.tabs.create({ url: url });
  }
}

browser.browserAction.onClicked.addListener(function () {
  openManager().catch(function (e) { console.error(e); });
});

browser.runtime.onMessage.addListener(function (msg) {
  if (!msg || typeof msg.type !== 'string') return undefined;
  switch (msg.type) {
    case 'lsr-restore':
      if (state.running) return Promise.resolve({ ok: false, error: 'A restore is already running.' });
      runRestore(msg.groups, msg.options).catch(function (e) { console.error(e); });
      return Promise.resolve({ ok: true });
    case 'lsr-cancel':
      state.cancelled = true;
      return Promise.resolve({ ok: true });
    case 'lsr-status':
      return Promise.resolve(snapshot(true));
    default:
      if (msg.type.indexOf('lsr-snap-') === 0 || msg.type === 'lsr-settings-set') {
        return handleSnapshotMessage(msg);
      }
      return undefined;
  }
});

browser.alarms.onAlarm.addListener(function (alarm) {
  if (alarm.name === ALARM) takeSnapshot(false).catch(function (e) { console.error(e); });
});

browser.windows.onRemoved.addListener(function () {
  clearTimeout(archiveTimer);
  archiveTimer = setTimeout(function () {
    archiveClosedWindows().catch(function (e) { console.error(e); });
  }, archiveDelay);
});

const ready = applySettings().then(refreshTooltip).catch(function (e) { console.error(e); });

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    runRestore: runRestore,
    chooseLive: chooseLive,
    getState: function () { return state; },
    ready: ready,
    takeSnapshot: takeSnapshot,
    archiveClosedWindows: archiveClosedWindows,
    getSettings: function () { return settings; },
    setArchiveDelay: function (ms) { archiveDelay = ms; }
  };
}
