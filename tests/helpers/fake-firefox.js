'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Like Firefox, only hand an extension the APIs its manifest asks for. A missing
// permission then shows up as `browser.alarms is undefined`, as it does for real.
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'extension', 'manifest.json'), 'utf8'));
const API_PERMISSION = { storage: 'storage', alarms: 'alarms', sessions: 'sessions' };
function withManifestPermissions(api) {
  Object.keys(API_PERMISSION).forEach((ns) => {
    if (!(MANIFEST.permissions || []).includes(API_PERMISSION[ns])) delete api[ns];
  });
  return api;
}

/**
 * A small stand-in for Firefox's WebExtension API, shared by the tests.
 *
 * It returns two `browser` objects over the same windows and tabs:
 *   bg   - what the background page sees
 *   page - what the manager page sees
 * Their `runtime.sendMessage` calls reach the other side's listeners, like a
 * real extension. Some addresses are refused, like Firefox does for about: ...
 */
function makeFirefox(opts = {}) {
  // As measured in a real Firefox (tests/e2e/addresses.e2e.js): some schemes are refused outright,
  // and so is a web address it cannot parse.
  const clickListeners = []; // the toolbar button's
  const createdListeners = []; // tabs.onCreated
  let badge = '';
  const refuse = opts.refuse || ((url) => /^(about|file|data|javascript|chrome|resource|blob|wss?):/i.test(url) ||
    (/^(https?|ftp):\/\//i.test(url) && !URL.canParse(url)));
  const containers = opts.containers || []; // cookieStoreIds that exist
  let nextWin = 100;
  let nextTab = 1;
  const wins = new Map();
  const bgListeners = [];
  const pageListeners = [];
  const store = new Map(); // storage.local; values are kept as JSON text, like the real structured clone
  const writes = []; // every key ever passed to storage.local.set, in order
  let storageFailure = null; // when set, storage.local.set rejects with it (a full disk, say)
  let buttonTitle = 'Tab Nap'; // the toolbar button's title; real Firefox returns exactly what setTitle was given, newlines included
  Object.keys(opts.storage || {}).forEach((k) => store.set(k, JSON.stringify(opts.storage[k]))); // data that was there before the extension started
  const storageListeners = [];
  const alarms = new Map();
  const alarmListeners = [];
  const removedListeners = [];
  let closedList = opts.recentlyClosed || [];

  const checkStore = (id) => {
    if (id && !containers.includes(id)) throw new Error('No cookie store exists with ID ' + id);
  };
  const pinnedCount = (w) => w.tabs.filter((t) => t.pinned).length;
  const mkTab = (p, w) => ({
    id: nextTab++,
    windowId: w.id,
    url: p.url,
    title: p.title,
    discarded: !!p.discarded,
    pinned: !!p.pinned,
    cookieStoreId: p.cookieStoreId
  });

  const deliver = async (listeners, msg) => {
    for (const f of listeners.slice()) {
      const r = f(msg);
      if (r) return r;
    }
    return undefined;
  };

  const shared = {
    wins,
    windows: {
      create: async ({ url, cookieStoreId }) => {
        if (refuse(url)) throw new Error('Illegal URL: ' + url);
        checkStore(cookieStoreId);
        const w = { id: nextWin++, tabs: [] };
        const t = mkTab({ url, cookieStoreId }, w);
        w.tabs.push(t);
        wins.set(w.id, w);
        return { id: w.id, tabs: [t] };
      },
      getAll: async () => [...wins.values()].map((w) => ({ id: w.id, incognito: !!w.incognito, tabs: w.tabs.slice() })),
      getCurrent: async () => ({ id: opts.currentWindow || 1 }),
      update: async () => ({}),
      onRemoved: { addListener: (f) => removedListeners.push(f) }
    },
    tabs: {
      onCreated: { addListener: (f) => createdListeners.push(f) },
      create: async (p) => {
        if (refuse(p.url)) throw new Error('Illegal URL: ' + p.url);
        if (p.pinned && p.discarded) throw new Error('Pinned tabs cannot be created and discarded.'); // as in real Firefox
        checkStore(p.cookieStoreId);
        const w = wins.get(p.windowId);
        const t = mkTab(p, w);
        // As in real Firefox: pinned tabs stay ahead of the others, whatever index is asked for.
        const at = p.index == null ? w.tabs.length : p.index;
        const n = pinnedCount(w);
        w.tabs.splice(p.pinned ? Math.min(at, n) : Math.max(at, n), 0, t);
        createdListeners.forEach((f) => f(t));
        return t;
      },
      query: async (q = {}) => {
        const all = [...wins.values()].flatMap((w) => w.tabs);
        return q.windowId == null ? all : all.filter((t) => t.windowId === q.windowId);
      },
      update: async (id, props) => {
        for (const w of wins.values()) {
          const t = w.tabs.find((x) => x.id === id);
          if (!t) continue;
          if (props.pinned && !t.pinned) { // pinning puts a tab after the other pinned ones
            w.tabs.splice(w.tabs.indexOf(t), 1);
            w.tabs.splice(pinnedCount(w), 0, t);
          }
          Object.assign(t, props);
        }
      },
      move: async (id, { index }) => {
        for (const w of wins.values()) {
          const from = w.tabs.findIndex((x) => x.id === id);
          if (from < 0) continue;
          const [t] = w.tabs.splice(from, 1);
          const n = pinnedCount(w);
          // Firefox ignores, without an error, a move that would mix pinned and other tabs.
          const allowed = t.pinned ? index <= n : index >= n;
          w.tabs.splice(allowed ? index : from, 0, t);
        }
      }
    },
    sessions: { getRecentlyClosed: async () => closedList },
    storage: {
      local: {
        get: async (keys) => {
          const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || {});
          const out = {};
          list.forEach((k) => { if (store.has(k)) out[k] = JSON.parse(store.get(k)); });
          return out;
        },
        set: async (obj) => {
          if (storageFailure) throw storageFailure;
          const changes = {};
          Object.keys(obj).forEach((k) => { store.set(k, JSON.stringify(obj[k])); writes.push(k); changes[k] = { newValue: obj[k] }; });
          storageListeners.forEach((f) => f(changes, 'local'));
        }
      },
      onChanged: { addListener: (f) => storageListeners.push(f) }
    },
    alarms: {
      create: (name, info) => { alarms.set(name, info); },
      clear: async (name) => alarms.delete(name),
      onAlarm: { addListener: (f) => alarmListeners.push(f) }
    },
    permissions: {
      request: async (req) => { (opts.requested = opts.requested || []).push(req); return opts.deny ? false : true; },
      contains: async () => !!opts.granted
    },
    browserAction: {
      onClicked: { addListener: (f) => clickListeners.push(f) },
      setBadgeText: async ({ text }) => { badge = text; },
      setBadgeBackgroundColor: async () => {},
      getBadgeText: async () => badge,
      setTitle: async ({ title }) => { buttonTitle = title; },
      getTitle: async () => buttonTitle
    }
  };

  const bg = withManifestPermissions(Object.assign({}, shared, {
    runtime: {
      getURL: (p) => 'moz-extension://x/' + p,
      onMessage: { addListener: (f) => bgListeners.push(f) },
      sendMessage: async (m) => deliver(pageListeners, m)
    }
  }));
  const page = withManifestPermissions(Object.assign({}, shared, {
    runtime: {
      getURL: (p) => 'moz-extension://x/' + p,
      onMessage: { addListener: (f) => pageListeners.push(f) },
      sendMessage: async (m) => deliver(bgListeners, m)
    }
  }));
  return {
    /** The person clicks the toolbar button. */
    clickButton: () => clickListeners.forEach((f) => f({})),
    wins, bg, page, store, writes, alarms,
    /** Make every later storage.local.set reject, like a full disk. */
    breakStorage: (message) => { storageFailure = new Error(message); },
    fixStorage: () => { storageFailure = null; },
    buttonTitle: () => buttonTitle,
    setClosed: (list) => { closedList = list; },
    fireAlarm: (name) => alarmListeners.forEach((f) => f({ name })),
    fireRemoved: (id) => removedListeners.forEach((f) => f(id))
  };
}

module.exports = { makeFirefox };
