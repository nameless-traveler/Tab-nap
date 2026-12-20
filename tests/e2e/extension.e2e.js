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
  inExtension, seedStorage, readStorage, waitFor, page, sleep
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
      assert.deepEqual((await readStorage(driver, SETTINGS))[SETTINGS], { schema: 1, snapshots: false, intervalMin: 30 });
    });

    it('Delete all names how many unreadable entries it will erase, erases nothing on no, and everything on yes', async () => {
      const data = v1Fixture();
      await seedStorage(driver, { [SNAPS]: [...data.lsr_snapshots, future(), null] });
      await openFreshManager(driver);
      await ui.openSnapshotPanel();

      await ui.click('#snap-clear');
      const asked = await confirmation();
      const text = await asked.getText();
      assert.match(text, /Delete all saved snapshots\? This cannot be undone\./);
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
});
