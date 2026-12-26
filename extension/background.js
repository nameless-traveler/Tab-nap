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
// lib/recover.js is loaded before this file by the manifest; the unit tests load this file in Node.
const recovery = typeof Recover === 'object' ? Recover : require('./lib/recover.js');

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
    remaining: 0, // tabs a stopped restore has not opened yet
    skipped: [], // { url, title, group, reason }
    errors: []
  };
}

let state = freshState();
let lastBroadcast = 0;
// What a stopped restore has not opened yet, for "Restore the rest": { groups, opts }.
// Kept in memory only, so it ends with Firefox; running the same restore again with
// "skip duplicates" covers that case.
let rest = null;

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
  let reason = reasonOf(why);
  // Firefox's words for a web address it cannot make sense of.
  if (/^Illegal URL/.test(reason)) reason = 'not a valid address';
  state.skipped.push({ url: tab.url, title: tab.title || '', group: group, reason: reason });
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

/** The addresses open in Firefox now, the extension's own pages aside. */
async function openAddresses() {
  const own = browser.runtime.getURL('');
  const urls = new Set();
  (await browser.tabs.query({})).forEach(function (t) {
    if (t.url && t.url.indexOf(own) !== 0) urls.add(t.url);
  });
  return urls;
}

async function tabIdsIn(windowId) {
  try {
    return (await browser.tabs.query({ windowId: windowId })).map(function (t) { return t.id; });
  } catch (e) {
    return []; // the window is gone
  }
}

/**
 * Open the group's tabs. Every tab dealt with is marked `handled`, and the tabs made are recorded
 * on the group (`windowId`, `made`, `liveI`), so that a stopped restore can be finished later.
 */
async function restoreGroup(group, opts) {
  const tabs = group.tabs;
  let order = null; // finishing a half-done window: the ids of its tabs, left to right
  if (group.made.length) {
    const ids = await tabIdsIn(group.windowId);
    if (ids.length) order = ids;
    else group.made = []; // that window was closed: what is left is restored like a new group
  }
  const resuming = order !== null;
  const inNewWindow = !resuming && opts.target !== 'current';
  // When resuming, only a tab that was still due to load does so.
  const liveK = resuming ? tabs.findIndex(function (t) { return t.i === group.liveI; }) : chooseLive(group, opts.loadMode);
  let windowId = resuming ? group.windowId : inNewWindow ? null : opts.windowId;
  let nextIndex = 0; // current-window mode: where the next tab goes
  let before = 0; // new-window mode: tabs placed left of the live tab so far
  let count = 1; // new-window mode: tabs in the window so far
  let liveCreated = -1;
  // Resuming: the tabs made earlier that are still there, to put the missing ones back between them.
  let later = [];
  if (resuming) {
    const there = new Set(order);
    later = group.made
      .filter(function (m) { return there.has(m.id); })
      .sort(function (a, b) { return a.i - b.i; });
  }

  function made(tab, id, live) {
    tab.handled = true;
    group.windowId = windowId;
    group.made.push({ i: tab.i, id: id });
    if (live) group.liveI = null;
  }
  if (!resuming) group.liveI = tabs[liveK].i;

  if (inNewWindow) {
    // The window must open with one real tab. Try the chosen one first; if
    // Firefox refuses its address, fall through to the next tabs in order.
    for (let n = 0; n < tabs.length; n++) {
      const k = (liveK + n) % tabs.length;
      try {
        const win = await createWindow(tabs[k].url, tabs[k].cookieStoreId);
        windowId = win.id;
        let tabId = win.tabs && win.tabs[0] && win.tabs[0].id;
        if (tabId == null) tabId = (await tabIdsIn(windowId))[0];
        if (tabs[k].pinned && tabId != null) {
          try {
            await browser.tabs.update(tabId, { pinned: true });
          } catch (e) {
            /* pinning is cosmetic */
          }
        }
        liveCreated = k;
        made(tabs[k], tabId, true);
        state.loaded++;
        tick();
        break;
      } catch (e) {
        tabs[k].handled = true;
        skipTab(tabs[k], group.label, e);
        tick();
      }
    }
    if (liveCreated < 0) throw new Error('Firefox would not open a window for these tabs.');
  } else if (!resuming) {
    nextIndex = (await browser.tabs.query({ windowId: windowId })).length;
  }

  let p = 0; // resuming: the first entry of `later` to the right of the current tab
  for (let k = 0; k < tabs.length; k++) {
    if (state.cancelled) break;
    const t = tabs[k];
    if (t.handled) continue;

    const isLive = !inNewWindow && k === liveK;
    let index;
    if (resuming) {
      while (p < later.length && later[p].i < t.i) p++;
      index = p < later.length ? order.indexOf(later[p].id) : order.length;
    } else {
      index = inNewWindow ? (k < liveCreated ? before : count) : nextIndex;
    }
    const props = { windowId: windowId, url: t.url, active: false, index: index };
    if (t.cookieStoreId) props.cookieStoreId = t.cookieStoreId;
    if (isLive) {
      if (t.pinned) props.pinned = true;
    } else {
      props.discarded = true; // appears in the tab bar, loads nothing
      if (t.title) props.title = t.title;
    }
    try {
      const tab = await createTab(props);
      // Firefox refuses to create a tab that is both pinned and discarded
      // ("Pinned tabs cannot be created and discarded"), but pinning it
      // afterwards works and keeps it discarded.
      if (t.pinned && !isLive) {
        try {
          await browser.tabs.update(tab.id, { pinned: true });
          // Pinning puts a tab after the other pinned ones, so one that belongs before the loading
          // tab (or before a tab made before a Stop) is moved back. Firefox ignores a move that
          // would take it out of the pinned tabs.
          await browser.tabs.move(tab.id, { index: index });
        } catch (e) {
          /* pinning is cosmetic */
        }
      }
      if (resuming) {
        order.splice(index, 0, tab.id);
      } else if (inNewWindow) {
        count++;
        if (k < liveCreated) before++;
      } else {
        nextIndex++;
      }
      made(t, tab.id, isLive);
      if (isLive) state.loaded++;
      else state.waiting++;
    } catch (e) {
      t.handled = true;
      skipTab(t, group.label, e);
    }
    tick();
  }
}

/** Restore prepared groups, and keep what is left if the person presses Stop. */
async function restoreGroups(groups, opts) {
  state.windowsTotal = groups.length;
  state.total = groups.reduce(function (n, g) { return n + g.tabs.length; }, 0);
  broadcast(true);

  try {
    for (const g of groups) {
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
    if (state.cancelled) {
      const left = groups
        .map(function (g) {
          return Object.assign({}, g, { tabs: g.tabs.filter(function (t) { return !t.handled; }) });
        })
        .filter(function (g) { return g.tabs.length; });
      state.remaining = left.reduce(function (n, g) { return n + g.tabs.length; }, 0);
      if (left.length) rest = { groups: left, opts: opts };
    }
    state.running = false;
    state.finished = true;
    broadcast(true);
  }
}

/** Finish a stopped restore. `windowId` is the window the person asked from. */
async function resumeRestore(windowId) {
  const todo = rest;
  rest = null;
  state = freshState();
  state.running = true;
  const opts = Object.assign({}, todo.opts);
  if (opts.target === 'current' && !(await tabIdsIn(opts.windowId)).length) opts.windowId = windowId;
  await restoreGroups(todo.groups, opts);
}

async function runRestore(groups, options) {
  state = freshState();
  state.running = true;
  rest = null; // a new restore replaces whatever an earlier stopped one left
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
      openUrls = await openAddresses();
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
    if (tabs.length) prepared.push({ label: g.label, tabs: tabs, loadIndex: g.loadIndex, made: [] });
  }
  await restoreGroups(prepared, opts);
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
// Has the person been told that snapshots are saved (the first-run notice)? Kept as `notice` in the
// stored settings: 'new' on a new install, 'answered' once they have chosen, absent for someone who
// had Tab Nap before the notice existed. null here means there is nothing to ask.
let pendingNotice = null;
// Spans of time whose closed windows are never archived, kept as `skip` in the stored settings:
// [{ from, to, why }], `to` null while it lasts. A pause, snapshots being off, and windows the
// person deleted. Without them the next archive pass would copy those windows from Firefox again.
let skips = [];
const SKIP_KEEP_MS = 60 * 24 * 3600000; // no archived window is kept longer than this
const SKIP_MAX = 200;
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
/** The pause in force, if any. */
function currentPause() {
  const now = Date.now();
  return skips.find(function (s) { return s.why === 'pause' && (s.to === null || s.to > now); }) || null;
}

function isSkipped(time) {
  return skips.some(function (s) { return time >= s.from && (s.to === null || time <= s.to); });
}

/** End every span of this kind that is still running. */
function endSpans(list, why) {
  const now = Date.now();
  return list.map(function (s) {
    return s.why === why && (s.to === null || s.to > now) ? Object.assign({}, s, { to: now }) : s;
  });
}

/** Change the stored spans. Call inside locked(). Does nothing to settings from a newer version. */
async function writeSkips(change) {
  const r = await browser.storage.local.get(SETTINGS_KEY);
  const read = LSR.readSettings(r[SETTINGS_KEY]);
  if (read.state === 'unreadable') return false;
  const next = LSR.mergeSettings(read.stored, read.settings);
  const old = Date.now() - SKIP_KEEP_MS;
  next.skip = change(Array.isArray(next.skip) ? next.skip : [])
    .filter(function (s) { return s.to === null || s.to > old; })
    .slice(-SKIP_MAX);
  await browser.storage.local.set({ [SETTINGS_KEY]: next });
  return true;
}

/** Start or end the span for snapshots being switched off or on, in settings about to be written. */
function noteSwitch(next) {
  const list = endSpans(Array.isArray(next.skip) ? next.skip : [], 'off');
  next.skip = next.snapshots ? list : list.concat({ from: Date.now(), to: null, why: 'off' });
}

/** Pause for an 'hour' or until Firefox 'restart's; anything else resumes. */
function pauseSnapshots(until) {
  return locked(async function () {
    const now = Date.now();
    const written = await writeSkips(function (list) {
      const ended = endSpans(list, 'pause');
      if (until !== 'hour' && until !== 'restart') return ended;
      return ended.concat({ from: now, to: until === 'hour' ? now + 3600000 : null, why: 'pause' });
    });
    if (!written) return { ok: false, error: PAUSED.settings };
    await applySettings();
    await refreshTooltip();
    return { ok: true };
  });
}

/** This background page has just started, so a pause "until Firefox restarts" is over. */
function endPauseOfLastRun() {
  return locked(async function () {
    const r = await browser.storage.local.get(SETTINGS_KEY);
    const stored = r[SETTINGS_KEY];
    const open = function (s) { return s.why === 'pause' && s.to === null; };
    if (!stored || !Array.isArray(stored.skip) || !stored.skip.some(open)) return;
    await writeSkips(function (list) { return endSpans(list, 'pause'); });
  });
}

/** On a new install, note that nothing here is older than the notice. */
function markNewInstall() {
  return locked(async function () {
    const r = await browser.storage.local.get([SETTINGS_KEY, SNAP_KEY]);
    if (r[SETTINGS_KEY] !== undefined || r[SNAP_KEY] !== undefined) return;
    const first = LSR.mergeSettings({}, {});
    first.notice = 'new';
    await browser.storage.local.set({ [SETTINGS_KEY]: first });
  });
}

/** The person's answer to the first-run notice. */
function answerNotice(keep) {
  return locked(async function () {
    const r = await browser.storage.local.get(SETTINGS_KEY);
    const read = LSR.readSettings(r[SETTINGS_KEY]);
    if (read.state === 'unreadable') return { ok: false, error: PAUSED.settings };
    const next = LSR.mergeSettings(read.stored, Object.assign({}, read.settings, keep ? {} : { snapshots: false }));
    next.notice = 'answered';
    if (!keep) noteSwitch(next);
    await browser.storage.local.set({ [SETTINGS_KEY]: next });
    await applySettings();
    if (!keep) {
      // Turned off on a new install: what was saved before they could say no goes too. History from
      // before the notice existed is theirs, and stays.
      if (read.stored.notice === 'new') {
        const store = await loadSnaps();
        if (store.recognised) await saveSnaps(store, []);
      }
      await setHint(0);
    }
    await refreshTooltip();
    return { ok: true };
  });
}

async function applySettings() {
  const r = await browser.storage.local.get(SETTINGS_KEY);
  const read = LSR.readSettings(r[SETTINGS_KEY]);
  settings = read.settings;
  settingsUnreadable = read.state === 'unreadable';
  skips = !settingsUnreadable && Array.isArray(read.stored.skip) ? read.stored.skip : [];
  const resting = currentPause();
  if (resting && resting.to) later(refreshTooltip, resting.to - Date.now() + 50);
  pendingNotice = !settingsUnreadable && settings.snapshots && read.stored.notice !== 'answered'
    ? { fresh: read.stored.notice === 'new' } : null;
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
    if (hintTabs) info.lost = hintTabs;
    const resting = currentPause();
    if (resting) {
      info.resting = resting.to
        ? 'until ' + new Date(resting.to).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : 'until Firefox restarts';
    }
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
      if (p.ok && !LSR.isExcluded(p.url, settings.exclude)) tabs.push(snapTab(t, p.url));
    });
    if (tabs.length) out.push({ kind: 'open', label: 'Window ' + (out.length + 1), tabs: tabs });
  });
  return out;
}

/** Save the open windows. Returns the new snapshot's id, or null if nothing changed. */
async function takeSnapshot(force) {
  if ((!settings.snapshots || settingsUnreadable || currentPause()) && !force) return null;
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

/** What Firefox lists as recently closed, cut down to the tabs an extension can open. */
async function recentlyClosed() {
  const windows = [];
  const tabs = [];
  let closed = [];
  try {
    closed = await browser.sessions.getRecentlyClosed({ maxResults: 25 });
  } catch (e) {
    return { windows: windows, tabs: tabs };
  }
  function usable(t) {
    const p = t.url ? LSR.prepareUrl(t.url) : { ok: false };
    return p.ok ? snapTab(t, p.url) : null;
  }
  closed.forEach(function (s) {
    const time = LSR.toMillis(s.lastModified) || Date.now();
    if (s.tab && usable(s.tab)) tabs.push({ time: time, tab: usable(s.tab) });
    if (!s.window || !Array.isArray(s.window.tabs)) return;
    const list = s.window.tabs.map(usable).filter(Boolean);
    if (list.length) windows.push({ time: time, tabs: list });
  });
  return { windows: windows, tabs: tabs };
}

/** Copy the windows Firefox lists as recently closed into our own archive. */
async function archiveClosedWindows() {
  if (!settings.snapshots || settingsUnreadable) return;
  const items = (await recentlyClosed()).windows
    .filter(function (w) { return !isSkipped(w.time); })
    .map(function (w) {
      return { time: w.time, tabs: w.tabs.filter(function (t) { return !LSR.isExcluded(t.url, settings.exclude); }) };
    })
    .filter(function (w) { return w.tabs.length; });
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
      // The time also identifies it: the never-save list may have changed what is left of the window.
      const known = list.some(function (s) {
        return s.source === 'closed' && (s.time === it.time || (s.sig === sig && s.tabCount === it.tabs.length));
      });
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
    case 'lsr-snap-pause':
      return pauseSnapshots(msg.until);
    case 'lsr-notice-answer':
      return answerNotice(!!msg.keep);
    case 'lsr-snap-list': {
      await ready; // the notice is known only once the settings have been read
      const store = await loadSnaps();
      // `unreadable` counts entries this version cannot read (they are kept untouched and not listed);
      // `paused` says why nothing is being saved, or is null; `health` is the last snapshot, whether the
      // open windows have changed since, the last failure and any warning (see describeHealth).
      return {
        settings: settings,
        notice: pendingNotice,
        pause: currentPause() ? { to: currentPause().to } : null,
        items: store.items.map(describeSnap),
        unreadable: store.unreadable.length,
        paused: pausedFor(store),
        health: await describeHealth(store, true)
      };
    }
    case 'lsr-recover': {
      const store = await loadSnaps();
      const closed = await recentlyClosed();
      return {
        entries: recovery.recoverable({
          open: await openAddresses(), closedWindows: closed.windows, closedTabs: closed.tabs, snapshots: store.items
        }),
        snapshotsOn: !!settings.snapshots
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
        const gone = store.items.find(function (s) { return s.id === msg.id && s.source === 'closed'; });
        await saveSnaps(store, store.items.filter(function (s) { return s.id !== msg.id; }));
        if (gone) {
          await writeSkips(function (list) { return list.concat({ from: gone.time, to: gone.time, why: 'deleted' }); });
          await applySettings();
        }
        await refreshTooltip();
        return { ok: true };
      });
    case 'lsr-snap-clear':
      // The person's own "Delete all" erases everything, including what this version cannot read.
      await locked(async function () {
        await browser.storage.local.set({ [SNAP_KEY]: [] });
        await writeSkips(function (list) { return list.concat({ from: 0, to: Date.now(), why: 'deleted' }); });
        await applySettings();
      });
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
        const next = LSR.mergeSettings(read.stored, Object.assign({}, read.settings, msg.settings));
        // Switching snapshots on or off in the panel answers the first-run notice too.
        if (next.snapshots !== read.settings.snapshots) {
          next.notice = 'answered';
          noteSwitch(next);
        }
        await browser.storage.local.set({ [SETTINGS_KEY]: next });
        await applySettings();
        if (!settings.snapshots) await setHint(0);
        else await refreshTooltip();
        return { ok: true, settings: settings };
      });
    default:
      return undefined;
  }
}

/* ------------------- hint after a lost session ------------------ */

const HINT_DELAY_MS = 20000; // long enough for Firefox to have put a session back
const HINT_RECHECK_MS = 1000;
let lastSessionTabs = 0; // tabs in the newest snapshot when this background page started
let hintTabs = 0; // that number while the toolbar button carries the hint
let recheckTimer = null;

/** A timer that does not by itself keep Node (the unit tests) running. */
function later(fn, ms) {
  const t = setTimeout(function () { fn().catch(function (e) { console.error(e); }); }, ms);
  if (t && t.unref) t.unref();
  return t;
}

/** Note the last session's size now, before this session's first snapshot becomes the newest. */
async function rememberLastSession() {
  const last = (await loadSnaps()).items.find(function (s) { return s.source === 'auto'; });
  lastSessionTabs = last ? last.tabCount : 0;
  if (recovery.looksLost(lastSessionTabs, 0)) later(checkForLostTabs, HINT_DELAY_MS);
}

async function tabsAreMissing() {
  return recovery.looksLost(lastSessionTabs, countTabs(await collectOpenWindows()));
}

/** Put the hint on the toolbar button (the number of tabs), or take it away (0). */
async function setHint(tabs) {
  hintTabs = tabs;
  if (tabs) await browser.browserAction.setBadgeBackgroundColor({ color: '#e3a000' });
  await browser.browserAction.setBadgeText({ text: tabs ? '!' : '' });
  await refreshTooltip();
}

async function checkForLostTabs() {
  if (!settings.snapshots || settingsUnreadable || !(await tabsAreMissing())) return;
  await setHint(lastSessionTabs);
}

// Tabs brought back by any route, Firefox's own "Restore previous session" included, end the hint.
browser.tabs.onCreated.addListener(function () {
  if (!hintTabs) return;
  clearTimeout(recheckTimer);
  recheckTimer = later(async function () {
    if (hintTabs && !(await tabsAreMissing())) await setHint(0);
  }, HINT_RECHECK_MS);
});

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
  if (hintTabs) setHint(0).catch(function (e) { console.error(e); });
  openManager().catch(function (e) { console.error(e); });
});

browser.runtime.onMessage.addListener(function (msg) {
  if (!msg || typeof msg.type !== 'string') return undefined;
  switch (msg.type) {
    case 'lsr-restore':
      if (state.running) return Promise.resolve({ ok: false, error: 'A restore is already running.' });
      runRestore(msg.groups, msg.options).catch(function (e) { console.error(e); });
      return Promise.resolve({ ok: true });
    case 'lsr-resume':
      if (state.running) return Promise.resolve({ ok: false, error: 'A restore is already running.' });
      if (!rest) return Promise.resolve({ ok: false, error: 'There is nothing left to restore from the stopped run.' });
      resumeRestore(msg.windowId).catch(function (e) { console.error(e); });
      return Promise.resolve({ ok: true });
    case 'lsr-cancel':
      state.cancelled = true;
      return Promise.resolve({ ok: true });
    case 'lsr-status':
      return Promise.resolve(snapshot(true));
    default:
      if (msg.type.indexOf('lsr-snap-') === 0 || msg.type === 'lsr-settings-set' || msg.type === 'lsr-recover' || msg.type === 'lsr-notice-answer') {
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

const ready = markNewInstall().catch(function (e) { console.error(e); }).then(endPauseOfLastRun).catch(function (e) { console.error(e); }).then(applySettings).then(rememberLastSession).then(refreshTooltip).catch(function (e) { console.error(e); });

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    runRestore: runRestore,
    chooseLive: chooseLive,
    getState: function () { return state; },
    ready: ready,
    takeSnapshot: takeSnapshot,
    checkForLostTabs: checkForLostTabs,
    archiveClosedWindows: archiveClosedWindows,
    getSettings: function () { return settings; },
    setArchiveDelay: function (ms) { archiveDelay = ms; }
  };
}
