'use strict';
/*
 * Runs the real extension in a real headless Firefox and looks at the real
 * tab bar. The unit tests use a simulated Firefox; this is the check that
 * the simulation matches the browser (it found a missing permission and a
 * pinned-tab rule that the simulation had hidden).
 *
 * Run it with: npm run test:e2e   (see helpers.js for the requirements)
 */
const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  startServer, writeSession, launch, chrome, INSPECT_TABS, openManager, openFreshManager, restartExtension,
  inExtension, seedStorage, readStorage, breakStorageWrites, fixStorageWrites, toolbarTooltip,
  holdTabCreation, tabCreationHeld, releaseTabCreation, waitFor, page, sleep
} = require('./helpers.js');

describe('Tab Nap in a real Firefox', { timeout: 300000 }, () => {
  let server;
  let driver;
  let ui;
  const tabsOf = async () => chrome(driver, INSPECT_TABS);
  const windowWith = async (count) => (await tabsOf()).find((w) => w.length === count);

  before(async () => {
    server = await startServer();
    driver = await launch();
    await openManager(driver);
    ui = page(driver);
  });

  after(async () => {
    if (driver) await driver.quit();
    if (server) await server.close();
  });

  it('starts, and the snapshot panel can talk to the background page', async () => {
    // This only works if the manifest grants the permissions the background script uses.
    await waitFor(async () => (await ui.text('#snaps-summary')).includes('(0)'), 'the snapshot list to load', 10000);
  });

  it('restores a 30-tab window: one tab loads, 29 wait, pinned tabs stay pinned, order and titles are kept', async () => {
    const closed = Array.from({ length: 30 }, (_, i) => [i + 1, `Article ${i + 1}`, i < 3]); // the first three are pinned
    await ui.loadSession(writeSession(server, closed));
    await ui.tickOnlyTheClosedWindow();
    await ui.restoreAndWait();
    await sleep(1000); // let the one loading tab reach the server

    const win = await waitFor(() => windowWith(30), 'a window with 30 tabs');
    assert.equal(win.filter((t) => !t.pending).length, 1, 'exactly one tab is loaded');
    assert.equal(server.pagesFetched(), 1, 'Firefox fetched only one of the 30 pages');
    assert.deepEqual(win.map((t, i) => t.pinned ? i : -1).filter((i) => i >= 0), [0, 1, 2], 'the first three tabs are pinned');
    assert.deepEqual(win.map((t) => t.url), closed.map(([n]) => server.url(n)), 'every address, in the original order');
    win.forEach((t, i) => {
      if (t.pending) assert.equal(t.label, `Article ${i + 1}`, 'a waiting tab shows its saved title');
    });
    assert.match(await ui.text('#result-text'), /Opened 30 tabs: 1 loading now and 29 waiting/);
  });

  it('does not open tabs that are already open, and says why', async () => {
    const closed = Array.from({ length: 30 }, (_, i) => [i + 1, `Article ${i + 1}`, i < 3]);
    await ui.loadSession(writeSession(server, closed));
    await ui.tickOnlyTheClosedWindow();
    await ui.restoreAndWait();

    assert.match(await ui.content('#skipped-reasons'), /30 × already open in Firefox/);
    assert.match(await ui.text('#result-text'), /^No tabs were opened/);
    assert.equal((await tabsOf()).filter((w) => w.length === 30).length, 1, 'no second copy of the window');
  });

  it('saves a snapshot on request, and not twice when nothing changed', async () => {
    await ui.openSnapshotPanel();
    await ui.click('#snap-now');
    await waitFor(async () => (await ui.text('#status')) === 'Snapshot saved.', 'the snapshot to be saved');
    assert.match(await ui.text('#snaps-summary'), /\(1\)/);
    await ui.click('#snap-now');
    await waitFor(async () => (await ui.text('#status')).startsWith('Nothing has changed'), 'the "nothing changed" message');
  });

  it('archives a window when it is closed, using the window list Firefox keeps', async () => {
    await chrome(driver, `
      for (const win of Services.wm.getEnumerator('navigator:browser')) {
        if (win.gBrowser.tabs.length === 30) win.close();
      }`);
    const entry = await waitFor(async () => {
      // Reopening the panel asks the background page for a fresh list.
      await driver.executeScript("document.querySelector('#snaps').open = false");
      await driver.executeScript("document.querySelector('#snaps').open = true");
      await sleep(500);
      const rows = await Promise.all((await ui.$$('#snap-list .snap')).map((r) => r.getText()));
      return rows.find((r) => r.startsWith('Closed window') && r.includes('30 tabs'));
    }, 'the closed window to appear in the archive', 15000);
    assert.ok(entry);
  });

  it('"Read current session" lists open windows and Firefox\'s recently closed windows', async () => {
    await ui.click('#read-live');
    await waitFor(async () => (await ui.text('#source-note')).includes('Closed windows are ticked'), 'the live session to be read');
    const rows = await Promise.all((await ui.$$('#windows .win')).map((li) => li.getText()));
    assert.ok(rows.some((r) => r.startsWith('Open window')), 'an open window is listed: ' + rows.join(' | '));
    assert.ok(rows.some((r) => r.startsWith('Closed window') && r.includes('30 tabs')), 'the closed window is listed with its tabs: ' + rows.join(' | '));
  });

  it('restores a 200-tab window with a single page load', async () => {
    const before = server.pagesFetched();
    const closed = Array.from({ length: 200 }, (_, i) => [1000 + i, `Big ${i}`, false]);
    await ui.loadSession(writeSession(server, closed));
    await ui.tickOnlyTheClosedWindow();
    await ui.restoreAndWait();
    await sleep(1000);
    const win = await waitFor(() => windowWith(200), 'a window with 200 tabs');
    assert.equal(win.filter((t) => !t.pending).length, 1);
    assert.equal(server.pagesFetched() - before, 1, 'one page load for 200 tabs');
  });

  describe('finishing a stopped restore (T-13)', () => {
    /** Restore 30 tabs (the fifth one loading, three pinned) and press Stop after `made` tabs besides the first. */
    async function restoreAndStop(base, made) {
      const closed = Array.from({ length: 30 }, (_, i) => [base + i, `Part ${base + i}`, i < 3]);
      await openFreshManager(driver);
      ui = page(driver);
      await ui.loadSession(writeSession(server, closed));
      await ui.tickOnlyTheClosedWindow();
      // A fixed loading tab, not the default "random", so that every run does the same thing.
      await driver.executeScript("document.querySelector('input[name=loadMode][value=active]').click()");
      await holdTabCreation(driver, made);
      await ui.click('#restore');
      await waitFor(() => tabCreationHeld(driver), 'the restore to get partway');
      await ui.click('#stop');
      await releaseTabCreation(driver);
      await waitFor(async () => !(await ui.isHidden('#result')), 'the stopped restore to report');
      return closed.map(([n]) => server.url(n));
    }
    const ours = async (all) => (await tabsOf()).map((w) => w.filter((t) => all.includes(t.url))).filter((w) => w.length);
    afterEach(async () => {
      await releaseTabCreation(driver);
    });

    it('opens only what is missing, into the half-done window, in the original order', async () => {
      const fetched = server.pagesFetched();
      const all = await restoreAndStop(3000, 10);
      assert.equal((await ours(all))[0].length, 11);
      assert.equal(await ui.text('#resume'), 'Restore the rest (19 tabs)');

      await ui.click('#resume');
      await waitFor(async () => (await ui.text('#result-title')) === 'Restore finished', 'the rest to be restored');
      await sleep(1000);
      const wins = await ours(all);
      assert.equal(wins.length, 1, 'no second window');
      assert.deepEqual(wins[0].map((t) => t.url), all, 'every address once, in order');
      assert.deepEqual(wins[0].map((t, i) => t.pinned ? i : -1).filter((i) => i >= 0), [0, 1, 2]);
      assert.equal(wins[0].filter((t) => !t.pending).length, 1);
      assert.equal(server.pagesFetched() - fetched, 1, 'still one page load for the window');
      assert.equal(await (await ui.$('#resume')).isDisplayed(), false, 'the offer is gone');
    });

    it('opens the missing tabs in a new window when the half-done one was closed', async () => {
      const all = await restoreAndStop(4000, 10);
      await chrome(driver, `
        for (const win of Services.wm.getEnumerator('navigator:browser')) {
          if (win.gBrowser.tabs.length === 11) win.close();
        }`);
      await ui.click('#resume');
      await waitFor(async () => (await ui.text('#result-title')) === 'Restore finished', 'the rest to be restored');
      await sleep(1000);
      const wins = await ours(all);
      assert.equal(wins.length, 1);
      assert.equal(wins[0].length, 19);
      assert.equal(wins[0].filter((t) => !t.pending).length, 1);
    });
  });

  describe('pinned tab order', () => {
    const closed = (base) => Array.from({ length: 6 }, (_, i) => ({ url: server.url(base + i), title: `P ${i}`, pinned: i < 3 }));
    const restore = (tabs, loadIndex) => inExtension(driver, `
      await browser.runtime.sendMessage({ type: 'lsr-restore', options: { target: 'window' },
        groups: [{ label: 'P', loadIndex: args[1], tabs: args[0] }] });`, tabs, loadIndex);
    const finished = () => waitFor(() => inExtension(driver,
      "return !(await browser.runtime.sendMessage({ type: 'lsr-status' })).running;"), 'the restore to finish');
    const windowOf = async (tabs) => {
      await sleep(800);
      return (await tabsOf()).find((w) => w.some((t) => t.url === tabs[0].url));
    };
    const order = (w) => w.map((t) => t.url + (t.pinned ? ' pinned' : ''));
    const wanted = (tabs) => tabs.map((t) => t.url + (t.pinned ? ' pinned' : ''));

    afterEach(async () => {
      await releaseTabCreation(driver);
    });

    it('is kept when the loading tab is the third pinned one', async () => {
      await openFreshManager(driver);
      const tabs = closed(6000);
      await restore(tabs, 2);
      await finished();
      assert.deepEqual(order(await windowOf(tabs)), wanted(tabs));
    });

    it('is kept when that restore is stopped and finished', async () => {
      await openFreshManager(driver);
      const tabs = closed(7000);
      await holdTabCreation(driver, 1);
      await restore(tabs, 2);
      await waitFor(() => tabCreationHeld(driver), 'the restore to get partway');
      await inExtension(driver, "await browser.runtime.sendMessage({ type: 'lsr-cancel' });");
      await releaseTabCreation(driver);
      await finished();
      await inExtension(driver, "await browser.runtime.sendMessage({ type: 'lsr-resume', windowId: (await browser.windows.getCurrent()).id });");
      await finished();
      assert.deepEqual(order(await windowOf(tabs)), wanted(tabs));
    });
  });

  describe('hidden controls', () => {
    /** Elements marked `hidden` that the style sheet shows anyway. */
    const leaking = () => driver.executeScript(`
      return [...document.querySelectorAll('[hidden]')].filter((e) => getComputedStyle(e).display !== 'none')
        .map((e) => e.id || e.className);`);
    const shown = async (sel) => (await ui.$(sel)).isDisplayed();

    afterEach(async () => {
      await releaseTabCreation(driver);
    });

    it('stay out of sight: no progress bar when idle, no match buttons without a search', async () => {
      await openFreshManager(driver);
      ui = page(driver);
      assert.deepEqual(await leaking(), []);
      await ui.loadSession(writeSession(server, Array.from({ length: 6 }, (_, i) => [8000 + i, `H ${i}`, false])));
      await ui.tickOnlyTheClosedWindow();
      assert.deepEqual(await leaking(), []);
      assert.equal(await shown('#stop'), false);
      assert.equal(await shown('#restore'), true);
    });

    it('swap over while a restore runs, and back afterwards', async () => {
      await holdTabCreation(driver, 2);
      await ui.click('#restore');
      await waitFor(() => tabCreationHeld(driver), 'the restore to get partway');
      assert.deepEqual(await leaking(), []);
      assert.equal(await shown('#stop'), true);
      assert.equal(await shown('#restore'), false);
      await releaseTabCreation(driver);
      await waitFor(async () => !(await ui.isHidden('#result')), 'the restore to finish');
      assert.deepEqual(await leaking(), []);
      assert.equal(await shown('#stop'), false);
      assert.equal(await shown('#restore'), true);
    });
  });

  describe('stored data versions (T-06)', () => {
    const SNAPS = 'lsr_snapshots';
    const SETTINGS = 'lsr_settings';
    const DEFAULT_SETTINGS = { schema: 1, snapshots: true, intervalMin: 5 };

    /** What version 1.1.1 wrote (frozen, no `schema`), with its times moved to now so retention keeps it. */
    function v1Fixture() {
      const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'storage-v1.json'), 'utf8'));
      const shift = Date.now() - 1796716000000;
      data.lsr_snapshots.forEach((s) => { s.time += shift; });
      return data;
    }
    const future = () => ({ schema: 2, id: 'from-a-newer-version', time: Date.now() - 1000, source: 'auto', tabCount: 9, windows: 'a shape this version does not know' });
    const snaps = async () => (await readStorage(driver, SNAPS))[SNAPS];
    const summary = () => ui.content('#snaps-summary');
    const confirmation = async () => waitFor(() => driver.switchTo().alert(), 'the confirmation question');

    afterEach(async () => {
      try { await (await driver.switchTo().alert()).dismiss(); } catch (e) { /* none open */ }
      await seedStorage(driver, { [SNAPS]: [] });
    });

    it('loads what version 1.1.1 wrote at startup, counts what it cannot read, and writes that back untouched', async () => {
      const data = v1Fixture();
      const unreadable = [future(), null];
      await seedStorage(driver, { [SNAPS]: [...data.lsr_snapshots, ...unreadable], [SETTINGS]: data.lsr_settings });
      await restartExtension(driver); // the background page reads both keys as Firefox does at startup

      await waitFor(async () => (await summary()) === 'Saved snapshots (3), 2 unreadable', 'the count of readable and unreadable entries');
      assert.match(await ui.content('#snap-notice'), /^Not shown: 2 saved entries this version of Tab Nap cannot read/);
      await ui.openSnapshotPanel();
      assert.equal(await (await ui.$('#snap-interval')).getAttribute('value'), '30', 'the version 1 settings were read');
      const rows = await Promise.all((await ui.$$('#snap-list .snap')).map((r) => r.getText()));
      assert.equal(rows.length, 3);
      assert.ok(rows.some((r) => r.includes('2 windows, 4 tabs')), rows.join(' | '));
      assert.ok(rows.some((r) => r.startsWith('Closed window') && r.includes('2 tabs')), rows.join(' | '));

      // Saving a new snapshot rewrites the list; what it cannot read must come back exactly as it was.
      await chrome(driver, 'gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });', server.url(9001));
      await ui.click('#snap-now');
      await waitFor(async () => (await ui.text('#status')) === 'Snapshot saved.', 'the snapshot to be saved');
      const after = await snaps();
      assert.deepEqual(after.slice(-2), unreadable, 'written back exactly as they were');
      assert.ok(after.some((s) => s && s.schema === 1), 'the new snapshot carries the schema');
      data.lsr_snapshots.forEach((old) => {
        assert.deepEqual(after.find((s) => s && s.id === old.id), old, 'a version 1 record is not rewritten');
      });

      // Changing a setting stamps the schema on the version 1 settings. Turn the timer off here so that
      // an automatic snapshot cannot land in the middle of the tests that follow.
      const res = await inExtension(driver, 'return await browser.runtime.sendMessage(args[0]);', { type: 'lsr-settings-set', settings: { snapshots: false, intervalMin: 30 } });
      assert.equal(res.ok, true);
      // Switching snapshots off in the panel also answers the first-run notice, and notes from when
      // closed windows are not to be archived.
      const { skip, ...settings } = (await readStorage(driver, SETTINGS))[SETTINGS];
      assert.deepEqual(settings, { schema: 1, snapshots: false, intervalMin: 30, notice: 'answered' });
      assert.deepEqual(skip.map((s) => [s.to, s.why]), [[null, 'off']]);
    });

    it('Delete all names how many unreadable entries it will erase, erases nothing on no, and everything on yes', async () => {
      const data = v1Fixture();
      await seedStorage(driver, { [SNAPS]: [...data.lsr_snapshots, future(), null] });
      await openFreshManager(driver);
      await ui.openSnapshotPanel();

      await ui.click('#snap-clear');
      const asked = await confirmation();
      const text = await asked.getText();
      assert.match(text, /Delete all snapshots and archived closed windows\? This cannot be undone\./);
      assert.match(text, /This also erases 2 saved entries this version of Tab Nap cannot read\./);
      await asked.dismiss();
      assert.equal((await snaps()).length, 5, 'saying no erases nothing');

      await ui.click('#snap-clear');
      await (await confirmation()).accept();
      await waitFor(async () => (await snaps()).length === 0, 'everything to be erased');
      await waitFor(async () => (await summary()) === 'Saved snapshots (0)', 'the panel to show nothing left');
    });

    it('pauses, says so, and leaves a container it does not recognise alone until Delete all', async () => {
      const container = { schema: 2, items: [{ id: 'from-a-newer-version', windows: [] }] };
      await seedStorage(driver, { [SNAPS]: container });
      await openFreshManager(driver);
      await waitFor(async () => (await summary()) === 'Saved snapshots (0), paused', 'the paused summary');
      assert.match(await ui.content('#snap-notice'), /^Snapshots are paused\. .*does not recognise/);

      await ui.openSnapshotPanel();
      await ui.click('#snap-now');
      await waitFor(async () => (await ui.text('#status')).startsWith('Snapshots are paused.'), 'the pause message after "Save a snapshot now"');
      assert.equal(await (await ui.$('#status')).getAttribute('data-kind'), 'error');
      assert.deepEqual(await snaps(), container, 'nothing was written over it');

      await ui.click('#snap-clear');
      const asked = await confirmation();
      assert.match(await asked.getText(), /This also erases saved data in a format this version of Tab Nap does not recognise\./);
      await asked.accept();
      await waitFor(async () => Array.isArray(await snaps()) && (await snaps()).length === 0, 'the container to be erased');
      await waitFor(async () => (await summary()) === 'Saved snapshots (0)', 'the pause to end');
    });

    it('changing a setting keeps fields it does not know, and leaves the snapshots alone', async () => {
      const kept = [{ ...v1Fixture().lsr_snapshots[1], schema: 1, id: 'kept' }];
      await seedStorage(driver, { [SNAPS]: kept, [SETTINGS]: { schema: 1, snapshots: false, intervalMin: 5, addedLater: { keep: 'me' } } });
      await restartExtension(driver);
      await ui.openSnapshotPanel();
      await driver.executeScript("const s = document.querySelector('#snap-interval'); s.value = '60'; s.dispatchEvent(new Event('change', { bubbles: true }));");
      await waitFor(async () => (await readStorage(driver, SETTINGS))[SETTINGS].intervalMin === 60, 'the new interval to be stored');
      assert.deepEqual((await readStorage(driver, SETTINGS))[SETTINGS], { schema: 1, snapshots: false, intervalMin: 60, addedLater: { keep: 'me' } });
      assert.deepEqual(await snaps(), kept);
    });

    it('settings from a newer version are left exactly as they are, snapshots pause, and the controls are locked', async () => {
      const newer = { schema: 2, snapshots: false, intervalSeconds: 90 };
      try {
        await seedStorage(driver, { [SETTINGS]: newer });
        await restartExtension(driver);
        await waitFor(async () => (await summary()).endsWith(', paused'), 'the paused summary');
        assert.match(await ui.content('#snap-notice'), /^Automatic snapshots are paused\. Your snapshot settings were saved by a newer version/);
        assert.equal(await (await ui.$('#snap-on')).isEnabled(), false);
        assert.equal(await (await ui.$('#snap-interval')).isEnabled(), false);
        assert.deepEqual((await readStorage(driver, SETTINGS))[SETTINGS], newer, 'not overwritten by startup');
        const res = await inExtension(driver, 'return await browser.runtime.sendMessage(args[0]);', { type: 'lsr-settings-set', settings: { snapshots: true, intervalMin: 10 } });
        assert.equal(res.ok, false);
        assert.deepEqual((await readStorage(driver, SETTINGS))[SETTINGS], newer, 'nor by a change the person asks for');
      } finally {
        await seedStorage(driver, { [SETTINGS]: DEFAULT_SETTINGS });
        await restartExtension(driver);
      }
    });
  });

  describe('snapshot health and visibility (T-05)', () => {
    const SNAPS = 'lsr_snapshots';
    const buttonTitle = () => inExtension(driver, 'return await browser.browserAction.getTitle({});');
    /** Firefox applies a new title to the real toolbar button a moment later, so wait for the tooltip to match. */
    const tooltip = (matches, what) => waitFor(async () => { const t = await toolbarTooltip(driver); return matches(t) ? t : false; }, what);
    const snaps = async () => (await readStorage(driver, SNAPS))[SNAPS];
    /** Open a tab in a normal window and wait until Firefox reports its address, so there is something to save. */
    async function addTab(n) {
      await chrome(driver, 'gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });', server.url(n));
      await waitFor(async () => (await tabsOf()).some((w) => w.some((t) => t.url === server.url(n))), `the tab for page ${n} to be open`);
    }
    /** Closing and opening the panel makes the manager ask the background page again. */
    async function refreshPanel() {
      await driver.executeScript("const d = document.querySelector('#snaps'); d.open = false; d.open = true;");
      await sleep(500);
    }

    before(async () => {
      await seedStorage(driver, { [SNAPS]: [] });
      await restartExtension(driver); // a background page with a clean health record
    });

    afterEach(async () => {
      try { await (await driver.switchTo().alert()).dismiss(); } catch (e) { /* none open */ }
      await fixStorageWrites(driver);
      await seedStorage(driver, { [SNAPS]: [] });
    });

    it('shows the last snapshot and whether the open windows have changed since, and the real toolbar tooltip follows it', async () => {
      await addTab(9101);
      await openFreshManager(driver);
      assert.equal(await ui.content('#snap-last'), 'No snapshot yet.');
      await tooltip((t) => t === 'Tab Nap\nNo snapshot yet', 'the toolbar tooltip to say there is no snapshot yet');
      assert.equal(await ui.isHidden('#snap-alert'), true, 'nothing is wrong');

      await ui.openSnapshotPanel();
      await ui.click('#snap-now');
      await waitFor(async () => (await ui.text('#status')) === 'Snapshot saved.', 'the snapshot to be saved');
      const saved = (await snaps()).find((s) => s.source === 'auto');
      const counts = `${saved.windows.length} window${saved.windows.length === 1 ? '' : 's'}, ${saved.tabCount} tab${saved.tabCount === 1 ? '' : 's'}`;
      assert.match(await ui.content('#snap-last'), new RegExp(`^Last snapshot: .+ \\(.+\\), ${counts}\\. Your open windows have not changed since\\.$`));

      const title = await buttonTitle();
      assert.match(title, new RegExp(`^Tab Nap\\nLast snapshot: .+ \\(${counts}\\)$`));
      await tooltip((t) => t === title, 'the real toolbar button to show exactly the title');

      await addTab(9102);
      await waitFor(async () => { await refreshPanel(); return (await ui.content('#snap-last')).endsWith('Your open windows have changed since.'); },
        'the manager to notice the new tab');
    });

    it('a failed write is shown plainly with a way to retry, and the toolbar tooltip says so, until a retry works', async () => {
      await addTab(9103);
      await openFreshManager(driver);
      await ui.openSnapshotPanel();
      await breakStorageWrites(driver, 'QuotaExceededError: The quota has been exceeded.');

      await ui.click('#snap-now');
      const failure = /^Tab Nap could not save a snapshot because the storage Firefox gives it, or the disk, is full\. Your open windows are not being backed up until this works\.$/;
      await waitFor(async () => failure.test(await ui.text('#status')), 'the failure message');
      assert.equal(await (await ui.$('#status')).getAttribute('data-kind'), 'error');
      assert.equal(await ui.isHidden('#snap-alert'), false, 'visible without any digging');
      assert.equal(await (await ui.$('#snap-alert')).getAttribute('data-kind'), 'error');
      assert.match(await ui.content('#snap-alert-text'), failure);
      assert.match(await ui.content('#snap-alert-detail'), /^Firefox said: QuotaExceededError: The quota has been exceeded\./);
      assert.equal(await ui.text('#snap-retry'), 'Try again');
      assert.equal((await snaps()).length, 0, 'nothing was written while storage was broken');
      await tooltip((t) => /^Tab Nap\nSnapshot problem: could not save\. Open Tab Nap to retry\./.test(t), 'the toolbar tooltip to report the problem');

      // The problem is still there, so trying again still says so.
      await ui.click('#snap-retry');
      await waitFor(async () => (await ui.content('#snap-alert-detail')).startsWith('Firefox said:') && failure.test(await ui.text('#status')), 'the failure to be reported again');

      await fixStorageWrites(driver);
      await ui.click('#snap-retry');
      await waitFor(async () => (await ui.text('#status')) === 'Snapshot saved.', 'the retry to save a snapshot');
      await waitFor(() => ui.isHidden('#snap-alert'), 'the alert to go away');
      assert.equal((await snaps()).filter((s) => s.source === 'auto').length, 1);
      await tooltip((t) => !/problem/.test(t) && /Last snapshot:/.test(t), 'the toolbar tooltip to drop the problem');
    });

    it('warns when automatic snapshots are off, and the toolbar tooltip says so', async () => {
      await openFreshManager(driver);
      await ui.openSnapshotPanel();
      await ui.click('#snap-on'); // off
      await waitFor(async () => !(await ui.isHidden('#snap-alert')), 'the warning to appear');
      assert.equal(await (await ui.$('#snap-alert')).getAttribute('data-kind'), 'warn');
      assert.match(await ui.content('#snap-alert-text'), /^Automatic snapshots are off, so nothing new is being saved/);
      assert.equal(await ui.isHidden('#snap-retry'), true);
      await tooltip((t) => /\nAutomatic snapshots are off$/.test(t), 'the toolbar tooltip to say snapshots are off');

      await ui.click('#snap-on'); // on again
      await waitFor(() => ui.isHidden('#snap-alert'), 'the warning to go away');
      await tooltip((t) => !/are off/.test(t), 'the toolbar tooltip to stop saying snapshots are off');
    });
  });
});
