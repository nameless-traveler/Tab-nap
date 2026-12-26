/*
 * Tab Nap: manager page.
 * Loads a session (file or live), lets you pick windows and tabs, and asks the
 * background page to restore them lazily. Needs the global `LSR`.
 */
(function () {
  'use strict';

  var MAX_TICKS = 48; // ticks drawn in a window's tab strip
  var MAX_ROWS = 1500; // rows listed when a window's tabs are expanded
  var LARGE_WINDOW = 1000; // tabs in one window from which a restore is slow enough to say so
  var MAX_LISTED = 100; // skipped addresses shown under one reason
  var CONTAINER_PERMS = { permissions: ['cookies'] };

  var groups = [];
  var running = false;
  var lastSkipped = [];
  var filter = { text: '', age: 'any' };
  var searchTimer = null;
  var showClosedTabs = false; // list the "recently closed tabs" groups too?

  function $(sel) { return document.querySelector(sel); }

  /** Tiny DOM builder. Text always goes in as text, never as HTML. */
  function h(tag, props) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else node.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) {
      var kids = [].concat(arguments[i]);
      for (var j = 0; j < kids.length; j++) if (kids[j] != null) node.append(kids[j]);
    }
    return node;
  }

  function plural(n, word) {
    return n.toLocaleString() + ' ' + word + (n === 1 ? '' : 's');
  }

  function fmtDate(ms) {
    try { return new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); }
    catch (e) { return new Date(ms).toLocaleString(); }
  }

  function fmtAgo(ms) {
    var diff = Math.max(Date.now() - ms, 0);
    var days = Math.round(diff / 86400000);
    var hours = Math.round(diff / 3600000);
    var mins = Math.round(diff / 60000);
    var rtf = null;
    try { rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }); } catch (e) { /* old engine */ }
    if (days >= 60) return rtf ? rtf.format(-Math.round(days / 30), 'month') : Math.round(days / 30) + ' months ago';
    if (days >= 1) return rtf ? rtf.format(-days, 'day') : days + ' days ago';
    if (hours >= 1) return rtf ? rtf.format(-hours, 'hour') : hours + ' hours ago';
    return rtf ? rtf.format(-mins, 'minute') : mins + ' minutes ago';
  }

  function setStatus(msg, kind) {
    var s = $('#status');
    s.textContent = msg || '';
    s.dataset.kind = kind || '';
  }

  function loadMode() { return $('input[name="loadMode"]:checked').value; }
  function target() { return $('input[name="target"]:checked').value; }

  /* ---------------------------- selection ---------------------------- */

  function isVisible(g) { return g.kind !== 'closedTabs' || showClosedTabs; }
  function visibleGroups() { return groups.filter(isVisible); }

  function selIdx(g) {
    var out = [];
    for (var i = 0; i < g.tabs.length; i++) if (g.tabs[i].sel) out.push(i);
    return out;
  }

  /** Which tab loads: chosen among the ticked tabs, by the "which tab loads" option. */
  function pickLoadIndex(g) {
    var idx = selIdx(g);
    if (!idx.length) return 0;
    var mode = loadMode();
    if (mode === 'first') return idx[0];
    if (mode === 'active') {
      var a = idx.find(function (i) { return g.tabs[i].active; });
      return a !== undefined ? a : idx[0];
    }
    return idx[Math.floor(Math.random() * idx.length)];
  }

  function ensureLive(g) {
    var t = g.tabs[g.loadIndex];
    if (!t || !t.sel) g.loadIndex = pickLoadIndex(g);
  }

  function rollLoadIndexes() {
    groups.forEach(function (g) { g.loadIndex = pickLoadIndex(g); });
  }

  function afterChange(g) {
    ensureLive(g);
    refreshGroup(g);
    updateSummary();
  }

  function setAll(list, value) {
    list.forEach(function (g) { g.tabs.forEach(function (t) { t.sel = value; }); });
    list.forEach(function (g) { ensureLive(g); refreshGroup(g); });
    updateSummary();
  }

  /** Tabs of the visible windows that pass the current search and age filter. */
  function setMatching(value) {
    var now = Date.now();
    visibleGroups().forEach(function (g) {
      g.tabs.forEach(function (t) {
        if (LSR.tabMatches(t, filter.text, filter.age, now)) t.sel = value;
      });
      ensureLive(g);
      refreshGroup(g);
    });
    updateSummary();
  }

  function isFiltering() { return filter.text.trim() !== '' || filter.age !== 'any'; }

  /** What the restore/export acts on: only ticked tabs, only windows with some. */
  function collectSelected() {
    return visibleGroups().map(function (g) {
      var sub = g.tabs.filter(function (t) { return t.sel; });
      if (!sub.length) return null;
      var live = sub.indexOf(g.tabs[g.loadIndex]);
      return { group: g, tabs: sub, loadIndex: live < 0 ? 0 : live };
    }).filter(Boolean);
  }

  /* ----------------------------- rendering ---------------------------- */

  function fillStrip(strip, g, idx) {
    var n = Math.min(idx.length, MAX_TICKS);
    var pos = idx.indexOf(g.loadIndex);
    var lit = pos < 0 ? -1 : Math.min(n - 1, Math.floor((pos * n) / idx.length));
    var ticks = [];
    for (var k = 0; k < n; k++) ticks.push(h('i', { class: k === lit ? 'awake' : '' }));
    strip.replaceChildren.apply(strip, ticks);
  }

  function refreshGroup(g) {
    var ui = g.ui;
    if (!ui) return;
    var idx = selIdx(g);
    ui.cb.checked = idx.length === g.tabs.length;
    ui.cb.indeterminate = idx.length > 0 && idx.length < g.tabs.length;
    ui.li.classList.toggle('on', idx.length > 0);
    ui.count.textContent = idx.length === g.tabs.length
      ? plural(g.tabs.length, 'tab')
      : idx.length.toLocaleString() + ' of ' + plural(g.tabs.length, 'tab') + ' selected';
    fillStrip(ui.strip, g, idx);
    if (ui.rows) {
      ui.rows.forEach(function (r, i) {
        r.cb.checked = !!g.tabs[i].sel;
        r.btn.setAttribute('aria-pressed', String(i === g.loadIndex));
      });
    }
  }

  function renderRow(g, i) {
    var t = g.tabs[i];
    var cb = h('input', { type: 'checkbox', class: 'tcb', 'aria-label': 'Restore this tab' });
    cb.checked = !!t.sel;
    var btn = h('button', { type: 'button', class: 'row', title: 'Make this the tab that loads', 'aria-pressed': String(i === g.loadIndex) },
      h('span', { class: 'dot' }),
      h('span', { class: 't', text: t.title || t.url }),
      h('span', { class: 'u', text: t.url }),
      t.lastAccessed ? h('span', { class: 'age', text: fmtAgo(t.lastAccessed) }) : null);
    cb.addEventListener('change', function () { t.sel = cb.checked; afterChange(g); });
    btn.addEventListener('click', function () { t.sel = true; g.loadIndex = i; afterChange(g); });
    g.ui.rows.set(i, { cb: cb, btn: btn });
    return h('li', { class: 'trow' }, cb, btn);
  }

  /** (Re)build the tab list of one window, honouring the search and age filter. */
  function renderRows(g) {
    var ui = g.ui;
    if (!ui) return;
    var ul = h('ul', { class: 'rows' });
    ui.rows = new Map();
    var now = Date.now();
    var total = 0;
    var shown = 0;
    for (var i = 0; i < g.tabs.length; i++) {
      if (isFiltering() && !LSR.tabMatches(g.tabs[i], filter.text, filter.age, now)) continue;
      total++;
      if (shown >= MAX_ROWS) continue;
      shown++;
      ul.append(renderRow(g, i));
    }
    if (total > shown) {
      ul.append(h('li', { class: 'more', text: (total - shown).toLocaleString() + ' more tabs are not listed here but are still part of the selection.' }));
    }
    if (ui.rowsEl) ui.rowsEl.replaceWith(ul); else ui.details.append(ul);
    ui.rowsEl = ul;
  }

  function renderGroup(g) {
    var cbId = 'cb-' + g.id;
    var cb = h('input', { type: 'checkbox', id: cbId });
    var strip = h('span', { class: 'strip', 'aria-hidden': 'true' });
    var count = h('span', { class: 'count' });

    var firstTab = g.tabs.find(function (t) { return t.active; }) || g.tabs[0];
    var noteText = g.note || firstTab.title || firstTab.url;
    var sub = h('div', { class: 'win-sub' },
      count,
      g.closedAt ? h('span', { text: 'Closed ' + fmtDate(g.closedAt) }) : null,
      h('span', { class: 'note-text', text: noteText }));

    var details = h('details', { class: 'tabs' }, h('summary', { text: 'Show tabs' }));
    var li = h('li', { class: 'win' },
      h('div', { class: 'win-head' },
        cb,
        h('div', {}, h('label', { class: 'win-name', for: cbId, text: g.label }), sub),
        strip),
      details);

    g.ui = { li: li, cb: cb, count: count, strip: strip, details: details, rows: null, rowsEl: null };
    details.addEventListener('toggle', function () {
      if (details.open && !g.ui.rowsEl) renderRows(g);
    });
    cb.addEventListener('change', function () {
      g.tabs.forEach(function (t) { t.sel = cb.checked; });
      afterChange(g);
    });
    return li;
  }

  function renderList() {
    var ul = $('#windows');
    ul.replaceChildren.apply(ul, groups.map(renderGroup));
    groups.forEach(refreshGroup);
  }

  function updateSummary() {
    var wins = 0;
    var tabs = 0;
    var largest = 0;
    visibleGroups().forEach(function (g) {
      var n = selIdx(g).length;
      if (n) { wins++; tabs += n; largest = Math.max(largest, n); }
    });
    var summary = $('#summary');
    if (!tabs) {
      summary.textContent = 'Nothing selected yet. Tick the windows or tabs you want back.';
    } else {
      summary.textContent = plural(tabs, 'tab') + ' selected in ' + plural(wins, 'window') + '. ' +
        plural(wins, 'tab') + ' will load now; ' + (tabs - wins).toLocaleString() + ' will wait until you click them.';
      // Into this window, everything ticked ends up in one window.
      var filling = target() === 'current' ? tabs : largest;
      if (filling >= LARGE_WINDOW) {
        summary.textContent += ' A window of ' + plural(filling, 'tab') + ' takes a while, because Firefox adds tabs more slowly' +
          ' as a window fills. You can press Stop and choose Restore the rest later.';
      }
    }
    $('#restore').disabled = running || !tabs;
    $('#save-json').disabled = !tabs;
    $('#save-html').disabled = !tabs;
  }

  /** Apply the search text and age choice: hide windows with no match, open the ones with some. */
  function applyFilter() {
    var active = isFiltering();
    var now = Date.now();
    var winHits = 0;
    var tabHits = 0;
    groups.forEach(function (g) {
      if (!g.ui) return;
      var hits = 0;
      if (active) {
        for (var i = 0; i < g.tabs.length; i++) {
          if (LSR.tabMatches(g.tabs[i], filter.text, filter.age, now)) hits++;
        }
      }
      var show = isVisible(g) && (!active || hits > 0);
      g.ui.li.hidden = !show;
      if (show && active) {
        winHits++;
        tabHits += hits;
        g.ui.details.open = true;
        renderRows(g);
      } else if (g.ui.rowsEl) {
        renderRows(g);
      }
    });
    $('#match-info').textContent = active ? plural(tabHits, 'matching tab') + ' in ' + plural(winHits, 'window') : '';
    $('#match-actions').hidden = !active;
  }

  function showGroups(list, note, preselect) {
    list.forEach(function (g) {
      var on = g.kind !== 'closedTabs' && !!preselect(g); // closed tabs are never ticked for you
      g.tabs.forEach(function (t) { t.sel = on; });
    });
    groups = list;
    filter = { text: '', age: 'any' };
    $('#q').value = '';
    $('#age').value = 'any';
    $('#age-wrap').hidden = !list.some(function (g) {
      return g.tabs.some(function (t) { return t.lastAccessed; });
    });
    rollLoadIndexes();
    updateClosedTabsOption();
    updateContainerOption();
    $('#source-note').textContent = note;
    $('#picker').hidden = false;
    $('#bar').hidden = false;
    $('#result').hidden = true;
    renderList();
    applyFilter();
    updateSummary();
    var smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    $('#picker').scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
  }

  /* ------------------------- recently closed tabs ---------------------- */

  function updateClosedTabsOption() {
    var closed = groups.filter(function (g) { return g.kind === 'closedTabs'; });
    var total = closed.reduce(function (n, g) { return n + g.tabs.length; }, 0);
    showClosedTabs = false;
    $('#show-closed-tabs').checked = false;
    $('#closed-wrap').hidden = !closed.length;
    $('#closed-label').textContent = 'Also list recently closed tabs (' + total.toLocaleString() + ')';
  }

  /* ------------------------------ containers --------------------------- */

  /** Offer the container option only when the loaded tabs include container tabs. */
  function updateContainerOption() {
    var any = countContainers(groups) > 0;
    $('#containers-wrap').hidden = !any;
    var box = $('#use-containers');
    box.checked = false;
    if (any) {
      // If the permissions were granted on an earlier visit, keep the option on.
      browser.permissions.contains(CONTAINER_PERMS).then(function (has) { box.checked = !!has; }).catch(function () {});
    }
  }

  async function onContainerToggle(e) {
    if (!e.target.checked) return;
    var granted = false;
    try { granted = await browser.permissions.request(CONTAINER_PERMS); } catch (err) { /* treated as denied */ }
    if (!granted) {
      e.target.checked = false;
      setStatus('Without that permission, container tabs open in the default container.', 'error');
    } else {
      setStatus('');
    }
  }

  /* ------------------------------ sources ----------------------------- */

  function countContainers(list) {
    return list.reduce(function (n, g) {
      return n + g.tabs.filter(function (t) { return t.containerId; }).length;
    }, 0);
  }

  async function handleFile(file) {
    try {
      setStatus('Reading ' + file.name + '…');
      await new Promise(function (r) { setTimeout(r, 30); }); // let the message paint first
      var bytes = new Uint8Array(await file.arrayBuffer());
      var res = LSR.parseFile(bytes);
      var total = res.groups.reduce(function (n, g) { return n + g.tabs.length; }, 0);
      var note = file.name + ' (' + res.via + ') holds ' + plural(res.groups.length, 'window') + ' and ' + plural(total, 'tab') + '.';
      var cont = countContainers(res.groups);
      if (cont) note += ' ' + plural(cont, 'tab') + ' came from container tabs. Tick "Open container tabs in their original containers" below to keep them there; otherwise they open in the default container.';
      setStatus('');
      showGroups(res.groups, note, function () { return true; });
    } catch (e) {
      setStatus(e && e.message ? e.message : String(e), 'error');
    }
  }

  function liveTab(t) {
    var tab = { url: t.url, title: t.title || '', pinned: !!t.pinned, active: !!t.active };
    var used = LSR.toMillis(t.lastAccessed);
    if (used) tab.lastAccessed = used;
    return tab;
  }

  async function readLive() {
    var own = browser.runtime.getURL('');
    var list = [];
    var wins = await browser.windows.getAll({ populate: true, windowTypes: ['normal'] });
    var n = 0;
    wins.forEach(function (w) {
      var tabs = (w.tabs || [])
        .filter(function (t) { return t.url && t.url.indexOf(own) !== 0; })
        .map(liveTab);
      if (tabs.length) list.push({ kind: 'open', label: 'Open window ' + (++n), tabs: tabs });
    });
    var closed = [];
    try {
      closed = await browser.sessions.getRecentlyClosed({ maxResults: 25 });
    } catch (e) { /* sessions API unavailable: only open windows */ }
    var c = 0;
    var closedTabs = [];
    closed.forEach(function (s) {
      if (s.tab && s.tab.url) closedTabs.push(liveTab(s.tab));
      if (!s.window || !Array.isArray(s.window.tabs)) return;
      var tabs = s.window.tabs.filter(function (t) { return t.url; }).map(liveTab);
      if (!tabs.length) return;
      var g = { kind: 'closed', label: 'Closed window ' + (++c), tabs: tabs };
      var when = LSR.toMillis(s.lastModified);
      if (when) g.closedAt = when;
      list.push(g);
    });
    if (closedTabs.length) list.push({ kind: 'closedTabs', label: 'Recently closed tabs', tabs: closedTabs });
    return LSR.finalize(list);
  }

  async function handleLive() {
    try {
      setStatus('Reading this Firefox…');
      var list = await readLive();
      if (!list.length) {
        setStatus('Firefox reported no windows to read.', 'error');
        return;
      }
      var closedCount = list.filter(function (g) { return g.kind === 'closed'; }).length;
      var note = closedCount
        ? 'Closed windows are ticked. Firefox itself only remembers the last 5 closed windows by default.'
        : 'No recently closed windows were found. Firefox only remembers the last 5 by default, and normally forgets them when it restarts.';
      setStatus('');
      showGroups(list, note, function (g) { return g.kind === 'closed'; });
    } catch (e) {
      setStatus(e && e.message ? e.message : String(e), 'error');
    }
  }

  /* ------------------------------ privacy ----------------------------- */

  var excludeEdited = false; // do not overwrite a list the person is typing

  function renderPrivacy(res) {
    var pause = res.pause;
    var on = res.settings.snapshots;
    $('#pause-hour').hidden = $('#pause-restart').hidden = !on || !!pause;
    $('#pause-resume').hidden = !on || !pause;
    $('#pause-state').textContent = !on || !pause ? ''
      : pause.to ? 'Paused until ' + new Date(pause.to).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '.'
        : 'Paused until Firefox restarts.';
    if (!excludeEdited) $('#exclude-list').value = (res.settings.exclude || []).join('\n');
  }

  async function pause(until) {
    var res = await send({ type: 'lsr-snap-pause', until: until });
    if (!res || !res.ok) setStatus((res && res.error) || 'The background page did not answer.', 'error');
    refreshSnaps();
  }

  async function saveExclusions() {
    var read = LSR.parseExclusions($('#exclude-list').value);
    var res = await send({ type: 'lsr-settings-set', settings: { exclude: read.patterns } });
    if (!res || !res.ok) {
      $('#exclude-status').textContent = (res && res.error) || 'Not saved: the background page did not answer.';
      return;
    }
    var n = read.patterns.length;
    $('#exclude-status').textContent = n.toLocaleString() + (n === 1 ? ' address' : ' addresses') + ' saved.' +
      (read.invalid.length ? ' Left out, not a host name: ' + read.invalid.join(', ') : '');
    excludeEdited = read.invalid.length > 0; // keep the bad lines on screen to be put right
    refreshSnaps();
  }

  /* ----------------------------- first run ---------------------------- */

  function renderNotice(res) {
    $('#first-run').hidden = !res.notice;
    if (!res.notice) return;
    $('#first-run-every').textContent = plural(res.settings.intervalMin, 'minute');
    $('#first-run-saved').textContent = res.notice.fresh
      ? 'Turn off also deletes anything saved so far.'
      : 'If you turn it off, what is already saved stays. You can delete it under Saved snapshots.';
  }

  /** Show the shortcut as it is now: the person may have changed it. */
  async function showShortcut() {
    if (!browser.commands) return;
    var found = (await browser.commands.getAll()).filter(function (c) { return c.name === '_execute_browser_action'; })[0];
    if (found && found.shortcut) $('#first-run-key').textContent = found.shortcut;
  }

  async function answerNotice(keep) {
    try {
      var res = await send({ type: 'lsr-notice-answer', keep: keep });
      if (!res || !res.ok) throw new Error((res && res.error) || 'The background page did not answer.');
    } catch (e) {
      setStatus(e.message || String(e), 'error');
    }
    refreshSnaps();
  }

  /* ------------------------------- recover ---------------------------- */

  var RECOVER_SHOWN = 5; // entries listed before "Show more"
  var PREVIEW = 3; // tab titles shown for each entry
  var recoverAsked = 0;
  var recoverAll = false;

  var KINDS = {
    closed: { title: 'Closed window', when: 'Closed' },
    snapshot: { title: 'Snapshot', when: 'Saved' },
    tabs: { title: 'Recently closed tabs', when: 'Last closed' }
  };

  async function refreshRecover() {
    var asked = ++recoverAsked;
    var res;
    try { res = await send({ type: 'lsr-recover' }); } catch (e) { return; }
    if (asked !== recoverAsked || !res || !res.entries) return; // a newer question is on its way
    var entries = res.entries;
    var shown = recoverAll ? entries : entries.slice(0, RECOVER_SHOWN);
    var list = $('#recover-list');
    list.replaceChildren.apply(list, shown.map(renderRecoverItem));
    $('#recover-more').hidden = shown.length === entries.length;
    $('#recover-more').textContent = 'Show ' + (entries.length - shown.length).toLocaleString() + ' more';
    var empty = $('#recover-empty');
    var wasEmpty = !empty.hidden;
    empty.hidden = entries.length > 0;
    empty.textContent = 'Nothing to recover: whatever Firefox and Tab Nap remember is open now, or nothing has been closed yet.' +
      (res.snapshotsOn ? '' : ' Snapshots are turned off, so Tab Nap is not keeping new ones.') +
      ' If you have a session file from Firefox, drop it anywhere on this page. The instructions below say where to find one.';
    if (!entries.length && !wasEmpty) $('#help').open = true;
  }

  function renderRecoverItem(entry) {
    var kind = KINDS[entry.kind];
    var all = entry.windows.reduce(function (list, w) { return list.concat(w.tabs); }, []);
    var counts = plural(entry.windows.length, 'window') + ', ' + plural(entry.tabCount, 'tab') + ' not open now';
    var preview = h('ul', { class: 'recover-tabs' });
    all.slice(0, PREVIEW).forEach(function (t) { preview.appendChild(h('li', { text: t.title || t.url, title: t.url })); });
    if (all.length > PREVIEW) preview.appendChild(h('li', { text: 'and ' + (all.length - PREVIEW).toLocaleString() + ' more' }));
    var button = h('button', {
      class: 'btn', type: 'button', text: 'Restore',
      'aria-label': 'Restore ' + kind.title.toLowerCase() + ', ' + kind.when.toLowerCase() + ' ' + fmtAgo(entry.time) + ', ' + counts
    });
    button.disabled = running;
    button.addEventListener('click', function () { recoverEntry(entry); });
    return h('li', { class: 'recover-item' },
      h('div', {},
        h('h3', { text: kind.title }),
        h('p', { class: 'recover-meta', text: kind.when + ' ' + fmtAgo(entry.time) + ' (' + fmtDate(entry.time) + ') · ' + counts }),
        preview),
      button);
  }

  /** Restore one entry: a new window each, one tab loading, nothing that is already open. */
  async function recoverEntry(entry) {
    var win = await browser.windows.getCurrent();
    var groups = entry.windows.map(function (w, i) {
      return {
        label: KINDS[entry.kind].title + (entry.windows.length > 1 ? ', window ' + (i + 1) : ''),
        loadIndex: Math.max(w.tabs.findIndex(function (t) { return t.active; }), 0),
        tabs: w.tabs
      };
    });
    await requestRun(groups.length, {
      type: 'lsr-restore',
      groups: groups,
      options: { target: 'window', windowId: win.id, loadMode: 'active', skipOpen: true }
    });
  }

  /* ------------------------------ snapshots --------------------------- */

  function send(msg) { return browser.runtime.sendMessage(msg); }

  async function refreshSnaps() {
    var res;
    refreshRecover(); // whatever changed the snapshots changes what can be recovered
    try { res = await send({ type: 'lsr-snap-list' }); } catch (e) { return; }
    if (!res || !res.settings) return;
    renderNotice(res);
    renderPrivacy(res);
    $('#snap-on').checked = !!res.settings.snapshots;
    var sel = $('#snap-interval');
    var want = String(res.settings.intervalMin);
    var known = Array.prototype.some.call(sel.options, function (o) { return o.value === want; });
    if (!known) sel.append(h('option', { value: want, text: want + ' minutes' }));
    sel.value = want;
    var unreadable = res.unreadable || 0;
    var paused = res.paused || null;
    var settingsLocked = !!paused && paused.reason === 'settings';
    $('#snap-on').disabled = settingsLocked;
    sel.disabled = settingsLocked || !res.settings.snapshots;
    var summary = 'Saved snapshots (' + res.items.length.toLocaleString() + ')';
    if (unreadable) summary += ', ' + unreadable.toLocaleString() + ' unreadable';
    if (paused) summary += ', paused';
    $('#snaps-summary').textContent = summary;
    var notes = [];
    if (paused) notes.push(paused.message);
    if (unreadable) {
      notes.push('Not shown: ' + entries(unreadable) + ' this version of Tab Nap cannot read (probably written by a newer version, or damaged). ' +
        (unreadable === 1 ? 'It is' : 'They are') + ' left exactly as ' + (unreadable === 1 ? 'it is' : 'they are') + '. Delete all erases ' + (unreadable === 1 ? 'it' : 'them') + ' too.');
    }
    $('#snap-notice').textContent = notes.join(' ');
    $('#snap-notice').hidden = !notes.length;
    $('#snap-empty').hidden = res.items.length > 0 || unreadable > 0 || !!paused;
    var unrecognised = !!paused && paused.reason === 'container';
    $('#snap-clear').disabled = !res.items.length && !unreadable && !unrecognised;
    var ul = $('#snap-list');
    ul.replaceChildren.apply(ul, res.items.map(renderSnapItem));
    renderHealth(res.health, paused);
  }

  /**
   * The line above the panel that says whether the safety net works: the last snapshot and whether the
   * open windows have changed since, and, when something is wrong, a plain message with a way to retry.
   */
  function renderHealth(hl, paused) {
    var box = $('#snap-health');
    if (!hl) { box.hidden = true; return; }
    box.hidden = false;
    var line;
    if (paused && paused.reason === 'container') {
      line = 'Snapshots are paused. See Saved snapshots below.';
    } else if (hl.last) {
      line = 'Last snapshot: ' + fmtDate(hl.last.time) + ' (' + fmtAgo(hl.last.time) + '), ' +
        plural(hl.last.windowCount, 'window') + ', ' + plural(hl.last.tabCount, 'tab') + '.';
      if (hl.changedSince === true) line += ' Your open windows have changed since.';
      else if (hl.changedSince === false) line += ' Your open windows have not changed since.';
    } else {
      line = 'No snapshot yet.';
    }
    $('#snap-last').textContent = line;

    var alertBox = $('#snap-alert');
    var detail = $('#snap-alert-detail');
    var retry = $('#snap-retry');
    var text = '';
    var kind = 'warn';
    detail.hidden = true;
    retry.hidden = true;
    if (hl.error) {
      kind = 'error';
      text = hl.error.message;
      detail.textContent = 'Firefox said: ' + hl.error.detail + ' (' + fmtDate(hl.error.time) + ')';
      detail.hidden = false;
      retry.textContent = 'Try again';
      retry.hidden = false;
    } else if (hl.warning === 'off') {
      text = 'Automatic snapshots are off, so nothing new is being saved and closed windows are not archived. Turn them on under Saved snapshots below.';
    } else if (hl.warning === 'stale') {
      text = 'Snapshots are on, but none has been saved or checked for more than a day. Save one now; if this keeps coming back, restart Firefox.';
      retry.textContent = 'Save a snapshot now';
      retry.hidden = false;
    }
    $('#snap-alert-text').textContent = text;
    alertBox.dataset.kind = kind;
    alertBox.hidden = !text;
  }

  function entries(n) {
    return n.toLocaleString() + (n === 1 ? ' saved entry' : ' saved entries');
  }

  function renderSnapItem(it) {
    var closed = it.source === 'closed';
    var counts = closed ? plural(it.tabCount, 'tab') : plural(it.windowCount, 'window') + ', ' + plural(it.tabCount, 'tab');
    var open = h('button', { type: 'button', class: 'ghost', text: 'Open' });
    var del = h('button', { type: 'button', class: 'ghost', text: 'Delete', 'aria-label': 'Delete this snapshot' });
    open.addEventListener('click', function () { openSnapshot(it); });
    del.addEventListener('click', async function () {
      await send({ type: 'lsr-snap-delete', id: it.id });
      refreshSnaps();
    });
    return h('li', { class: 'snap' },
      h('span', { class: 'snap-kind', text: closed ? 'Closed window' : 'Snapshot' }),
      h('span', { class: 'snap-when', text: fmtDate(it.time) }),
      h('span', { class: 'snap-count', text: counts }),
      h('span', { class: 'pair' }, open, del));
  }

  async function openSnapshot(it) {
    var res = await send({ type: 'lsr-snap-get', id: it.id });
    if (!res) {
      setStatus('That snapshot is no longer available.', 'error');
      refreshSnaps();
      return;
    }
    var list = LSR.finalize(res.windows.map(function (w) {
      var g = { kind: w.kind, label: w.label, tabs: w.tabs };
      if (res.source === 'closed') g.closedAt = res.time;
      return g;
    }));
    var note = (res.source === 'closed' ? 'Window closed ' : 'Snapshot taken ') + fmtDate(res.time) + '.';
    if (res.source !== 'closed') note += ' Tick the windows you want back.';
    setStatus('');
    showGroups(list, note, function (g) { return g.kind === 'closed'; });
  }

  function sendSettings() {
    return send({
      type: 'lsr-settings-set',
      settings: { snapshots: $('#snap-on').checked, intervalMin: Number($('#snap-interval').value) }
    }).then(function (r) {
      if (r && r.ok === false) setStatus(r.error, 'error');
      return refreshSnaps();
    });
  }

  /* ------------------------------ exporting --------------------------- */

  function stamp() {
    var d = new Date();
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes());
  }

  function download(name, text, mime) {
    var url = URL.createObjectURL(new Blob([text], { type: mime }));
    var a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  }

  function exportGroups(list, fmt) {
    if (fmt === 'json') download('firefox-session-' + stamp() + '.json', LSR.toJson(list), 'application/json');
    else download('firefox-session-' + stamp() + '.html', LSR.toHtml(list), 'text/html');
  }

  function exportSelected(fmt) {
    exportGroups(collectSelected().map(function (s) {
      return Object.assign({}, s.group, { tabs: s.tabs });
    }), fmt);
  }

  async function backupLive(fmt) {
    try {
      var list = await readLive();
      if (!list.length) { setStatus('Nothing to back up.', 'error'); return; }
      exportGroups(list, fmt);
      setStatus('Saved ' + plural(list.length, 'window') + ' to your downloads.');
    } catch (e) {
      setStatus(e && e.message ? e.message : String(e), 'error');
    }
  }

  /* ------------------------------ restoring --------------------------- */

  function setRunning(on) {
    running = on;
    $('#idle-row').hidden = on;
    $('#busy-row').hidden = !on;
    // A restore started from Recover needs the bar only while it runs.
    if (!on && $('#picker').hidden) $('#bar').hidden = true;
    Array.from($('#recover-list').querySelectorAll('button')).forEach(function (b) { b.disabled = on; });
    updateSummary();
  }

  /** Ask the background page to restore or resume, and show its progress. */
  async function requestRun(windows, message) {
    $('#result').hidden = true;
    $('#bar').hidden = false; // the Stop button lives there
    setRunning(true);
    renderProgress({ total: 0, done: 0, windowsDone: 0, windowsTotal: windows, running: true });
    try {
      var res = await browser.runtime.sendMessage(message);
      if (!res || !res.ok) throw new Error((res && res.error) || 'The background page did not answer.');
    } catch (e) {
      setRunning(false);
      setStatus(e.message || String(e), 'error');
    }
  }

  async function startRestore() {
    var sel = collectSelected();
    if (!sel.length) return;
    var win = await browser.windows.getCurrent();
    var payload = sel.map(function (s) {
      return {
        label: s.group.label,
        loadIndex: s.loadIndex,
        tabs: s.tabs.map(function (t) { return { url: t.url, title: t.title, pinned: t.pinned, active: t.active, containerId: t.containerId }; })
      };
    });
    await requestRun(sel.length, {
      type: 'lsr-restore',
      groups: payload,
      options: { target: target(), windowId: win.id, loadMode: loadMode(), skipOpen: $('#skip-open').checked,
        containers: $('#use-containers').checked && !$('#containers-wrap').hidden }
    });
  }

  /** Finish a stopped restore: the background page still holds what it had not opened. */
  async function resumeRestore() {
    var win = await browser.windows.getCurrent();
    await requestRun(1, { type: 'lsr-resume', windowId: win.id });
  }

  function renderProgress(s) {
    var prog = $('#prog');
    prog.max = Math.max(s.total || 0, 1);
    prog.value = s.done || 0;
    $('#progress-text').textContent =
      (s.done || 0).toLocaleString() + ' of ' + (s.total || 0).toLocaleString() + ' tabs, window ' +
      Math.min((s.windowsDone || 0) + 1, s.windowsTotal || 1) + ' of ' + (s.windowsTotal || 1);
    if (s.finished) {
      setRunning(false);
      showResult(s);
      refreshRecover(); // what was brought back is open now
    } else if (s.running && !running) {
      setRunning(true);
    }
  }

  /** One reason in the result, with the addresses it applies to. */
  function skippedUnder(byReason, reason) {
    var urls = byReason[reason];
    var list = h('ul', {});
    urls.slice(0, MAX_LISTED).forEach(function (u) {
      u = u || '(no address)';
      // A data: address can run to megabytes; the box below has it in full.
      list.appendChild(h('li', { text: u.length > 120 ? u.slice(0, 119) + '…' : u }));
    });
    if (urls.length > MAX_LISTED) {
      list.appendChild(h('li', { text: 'and ' + (urls.length - MAX_LISTED).toLocaleString() + ' more, all in the box below' }));
    }
    var item = h('li', { text: urls.length.toLocaleString() + ' × ' + reason });
    item.appendChild(list);
    return item;
  }

  function showResult(s) {
    $('#result').hidden = false;
    $('#result-title').textContent = s.cancelled ? 'Restore stopped' : 'Restore finished';
    var opened = (s.loaded || 0) + (s.waiting || 0);
    var skippedCount = (s.skipped || []).length;
    if (!opened && skippedCount) {
      $('#result-text').textContent = 'No tabs were opened. ' + plural(skippedCount, 'selected tab') +
        (skippedCount === 1 ? ' was' : ' were') + ' skipped; the reasons are listed here.';
    } else {
      $('#result-text').textContent =
        'Opened ' + plural(opened, 'tab') + ': ' + (s.loaded || 0).toLocaleString() + ' loading now and ' +
        (s.waiting || 0).toLocaleString() + ' waiting. Click a waiting tab in the tab bar to load it.';
    }

    var boxes = [];
    if (s.inContainer) boxes.push(plural(s.inContainer, 'tab') + ' opened in their original containers.');
    if (s.containerFallback) boxes.push(plural(s.containerFallback, 'tab') + ' opened in the default container because their container no longer exists.');
    if (boxes.length) $('#result-text').textContent += ' ' + boxes.join(' ');

    var left = s.cancelled ? s.remaining || 0 : 0;
    $('#resume').hidden = !left;
    $('#resume').textContent = 'Restore the rest (' + plural(left, 'tab') + ')';

    var errs = $('#result-errors');
    errs.replaceChildren.apply(errs, (s.errors || []).map(function (e) { return h('li', { text: e }); }));

    var skipped = s.skipped || [];
    lastSkipped = skipped;
    $('#skipped-box').hidden = !skipped.length;
    $('#skipped-box').open = !opened && skipped.length > 0; // nothing opened: show why straight away
    if (skipped.length) {
      $('#skipped-sum').textContent = plural(skipped.length, 'tab') + ' skipped';
      var byReason = {};
      skipped.forEach(function (k) { (byReason[k.reason] = byReason[k.reason] || []).push(k.url); });
      var reasons = $('#skipped-reasons');
      reasons.replaceChildren.apply(reasons, Object.keys(byReason).map(skippedUnder.bind(null, byReason)));
      $('#skipped-text').value = skipped.map(function (k) { return k.url; }).join('\n');
    }
    $('#result').scrollIntoView({ block: 'nearest' });
  }

  async function copySkipped() {
    var text = lastSkipped.map(function (k) { return k.url; }).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      $('#copy-skipped').textContent = 'Copied';
    } catch (e) {
      var area = $('#skipped-text');
      area.select();
      document.execCommand('copy');
      $('#copy-skipped').textContent = 'Copied';
    }
    setTimeout(function () { $('#copy-skipped').textContent = 'Copy addresses'; }, 2000);
  }

  /* ------------------------------- wiring ----------------------------- */

  function wire() {
    $('#file').addEventListener('change', function (e) {
      var f = e.target.files[0];
      e.target.value = '';
      if (f) handleFile(f);
    });

    var depth = 0;
    window.addEventListener('dragenter', function (e) { e.preventDefault(); depth++; document.body.classList.add('dragging'); });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('dragleave', function () { if (--depth <= 0) { depth = 0; document.body.classList.remove('dragging'); } });
    window.addEventListener('drop', function (e) {
      e.preventDefault();
      depth = 0;
      document.body.classList.remove('dragging');
      var f = e.dataTransfer && e.dataTransfer.files[0];
      if (f) handleFile(f);
    });

    $('#read-live').addEventListener('click', handleLive);
    $('#backup-json').addEventListener('click', function () { backupLive('json'); });
    $('#backup-html').addEventListener('click', function () { backupLive('html'); });

    $('#sel-all').addEventListener('click', function () { setAll(visibleGroups(), true); });
    $('#sel-none').addEventListener('click', function () { setAll(visibleGroups(), false); });
    $('#match-on').addEventListener('click', function () { setMatching(true); });
    $('#match-off').addEventListener('click', function () { setMatching(false); });

    $('#q').addEventListener('input', function (e) {
      clearTimeout(searchTimer);
      var value = e.target.value;
      searchTimer = setTimeout(function () { filter.text = value; applyFilter(); }, 120);
    });
    $('#age').addEventListener('change', function (e) {
      filter.age = e.target.value;
      applyFilter();
    });

    $('#show-closed-tabs').addEventListener('change', function (e) {
      showClosedTabs = e.target.checked;
      applyFilter();
      updateSummary();
    });

    document.querySelectorAll('input[name="target"]').forEach(function (r) {
      r.addEventListener('change', updateSummary);
    });
    document.querySelectorAll('input[name="loadMode"]').forEach(function (r) {
      r.addEventListener('change', function () {
        rollLoadIndexes();
        groups.forEach(refreshGroup);
      });
    });

    $('#save-json').addEventListener('click', function () { exportSelected('json'); });
    $('#save-html').addEventListener('click', function () { exportSelected('html'); });

    $('#snaps').addEventListener('toggle', function (e) { if (e.target.open) refreshSnaps(); });
    $('#snap-on').addEventListener('change', sendSettings);
    $('#snap-interval').addEventListener('change', sendSettings);
    async function saveNow() {
      var r = await send({ type: 'lsr-snap-now' });
      if (r && r.ok === false) setStatus(r.error, 'error');
      else setStatus(r && r.saved ? 'Snapshot saved.' : 'Nothing has changed since the last snapshot.');
      refreshSnaps();
    }
    $('#snap-now').addEventListener('click', saveNow);
    $('#snap-retry').addEventListener('click', saveNow);
    $('#snap-clear').addEventListener('click', async function () {
      // Ask for the current numbers first, so the question says what will really be erased.
      var text = 'Delete all snapshots and archived closed windows? This cannot be undone.' +
        '\n\nYour settings, the never-save list among them, are kept. Firefox’s own history and recently closed list, ' +
        'and files you have exported, are not touched.';
      var now = null;
      try { now = await send({ type: 'lsr-snap-list' }); } catch (e) { now = null; }
      if (now && now.unreadable) {
        text += '\n\nThis also erases ' + entries(now.unreadable) + ' this version of Tab Nap cannot read.';
      } else if (now && now.paused && now.paused.reason === 'container') {
        text += '\n\nThis also erases saved data in a format this version of Tab Nap does not recognise.';
      }
      if (!window.confirm(text)) return;
      await send({ type: 'lsr-snap-clear' });
      refreshSnaps();
    });

    $('#restore').addEventListener('click', startRestore);
    $('#stop').addEventListener('click', function () { browser.runtime.sendMessage({ type: 'lsr-cancel' }); });
    $('#resume').addEventListener('click', resumeRestore);
    $('#copy-skipped').addEventListener('click', copySkipped);
    $('#use-containers').addEventListener('change', onContainerToggle);

    browser.runtime.onMessage.addListener(function (msg) {
      if (msg && msg.type === 'lsr-progress') renderProgress(msg.state);
    });

    $('#pause-hour').addEventListener('click', function () { pause('hour'); });
    $('#pause-restart').addEventListener('click', function () { pause('restart'); });
    $('#pause-resume').addEventListener('click', function () { pause(null); });
    $('#exclude-list').addEventListener('input', function () { excludeEdited = true; });
    $('#exclude-save').addEventListener('click', saveExclusions);
    $('#first-run-keep').addEventListener('click', function () { answerNotice(true); });
    $('#first-run-off').addEventListener('click', function () { answerNotice(false); });
    showShortcut().catch(function () { /* the text already names the default */ });
    $('#recover-more').addEventListener('click', function () { recoverAll = true; refreshRecover(); });
    // The toolbar button brings an open manager back, so look again whenever it comes into view.
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') refreshRecover(); });
    window.addEventListener('focus', refreshRecover);
    if (browser.sessions && browser.sessions.onChanged) browser.sessions.onChanged.addListener(refreshRecover);

    // If the page was reopened, pick up a running restore, or a stopped one that can be finished.
    browser.runtime.sendMessage({ type: 'lsr-status' }).then(function (s) {
      if (s && s.running) {
        $('#bar').hidden = false;
        renderProgress(s);
      } else if (s && s.cancelled && s.remaining) {
        showResult(s);
      }
    }).catch(function () {});
  }

  wire();
  refreshSnaps();
})();
