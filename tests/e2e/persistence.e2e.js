'use strict';
/*
 * Stored data outliving Firefox (T-21), in a real headless Firefox on a profile that is used twice:
 * after a normal quit, after the process is killed, and with data that version 1.1.1 wrote.
 * Firefox's own session restore is switched off, so that the windows can only come back from what
 * Tab Nap kept. Run with the other real-Firefox tests: npm run test:e2e
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  startServer, launch, killFirefox, chrome, INSPECT_TABS, openManager, openFreshManager,
  inExtension, seedStorage, readStorage, page, waitFor, sleep
} = require('./helpers.js');

const PREFS = { 'browser.sessionstore.resume_from_crash': false, 'browser.startup.page': 0 };
const STOP = {
  'after a normal restart': (driver) => driver.quit(),
  'after Firefox is killed': killFirefox
};

describe('stored data outlives Firefox (T-21)', () => {
  let server, driver, profile;

  beforeEach(async () => {
    server = await startServer();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-nap-profile-'));
    driver = await launch({ profile, prefs: PREFS });
  });
  afterEach(async () => {
    if (driver) await driver.quit();
    driver = null;
    if (server) await server.close();
    if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });

  const tabsOf = () => chrome(driver, INSPECT_TABS);
  const stored = async () => (await readStorage(driver, 'lsr_snapshots')).lsr_snapshots;
  /** The windows holding any of these addresses, as "address" or "address pinned", left to right. */
  const ours = async (urls) => (await tabsOf())
    .map((w) => w.filter((t) => urls.includes(t.url))).filter((w) => w.length);
  const shape = (wins) => wins.map((w) => w.map((t) => t.url + (t.pinned ? ' pinned' : '')));

  /** Stop Firefox the given way and start it again on the same profile. */
  async function restart(stop) {
    await stop(driver);
    driver = null;
    driver = await launch({ profile, prefs: PREFS });
  }

  /** In the manager: open the saved entry of this kind and size, tick everything and restore it. */
  async function restoreSaved(kind, size) {
    await openFreshManager(driver);
    const ui = page(driver);
    await ui.openSnapshotPanel();
    await waitFor(async () => (await ui.$$('#snap-list .snap')).length > 0, 'the saved entries to be listed');
    const rows = await ui.$$('#snap-list .snap');
    const texts = await Promise.all(rows.map((r) => r.getText()));
    const at = texts.findIndex((t) => t.startsWith(kind) && t.includes(size));
    assert.ok(at >= 0, `no ${kind} of ${size} among: ${texts.join(' | ')}`);
    await (await rows[at].findElement({ css: 'button' })).click(); // "Open"
    await waitFor(async () => !(await ui.isHidden('#picker')), 'the saved windows to be shown');
    await ui.click('#sel-all');
    await driver.executeScript("document.querySelector('input[name=loadMode][value=first]').click()");
    await ui.click('#restore');
    await waitFor(async () => !(await ui.isHidden('#result')), 'the restore to finish');
    await sleep(1500);
    assert.equal(await ui.text('#result-title'), 'Restore finished');
  }

  for (const [when, stop] of Object.entries(STOP)) {
    it(`keeps the snapshot and the closed window ${when}, and restores from both`, async () => {
      const url = (n) => server.url(n);
      const openUrls = [101, 102, 103, 104].map(url);
      const closedUrls = [105, 106].map(url);

      // Two open windows for a snapshot (one with a pinned tab), then a third one that gets closed.
      await openManager(driver);
      await inExtension(driver, `
        const [a, b, c] = args;
        await browser.tabs.create({ url: a, active: false });
        const win = await browser.windows.create({ url: b });
        await browser.tabs.update(win.tabs[0].id, { pinned: true });
        for (const u of c) await browser.tabs.create({ windowId: win.id, url: u, active: false });`,
        openUrls[0], openUrls[1], openUrls.slice(2));
      const loaded = (urls) => waitFor(async () => {
        const all = (await tabsOf()).flat();
        return urls.every((u) => all.some((t) => t.url === u));
      }, 'the pages to open');
      await loaded(openUrls);
      await sleep(1000); // for the titles
      const savedShape = shape(await ours(openUrls));
      await inExtension(driver, "await browser.runtime.sendMessage({ type: 'lsr-snap-now' });");

      const closing = await inExtension(driver, 'return (await browser.windows.create({ url: args[0] })).id;', closedUrls);
      await loaded(closedUrls);
      await sleep(1000);
      await inExtension(driver, 'await browser.windows.remove(args[0]);', closing);
      await waitFor(async () => (await stored()).some((s) => s.source === 'closed'), 'the closed window to be archived', 20000);
      const before = await stored();
      assert.deepEqual(before.map((s) => [s.source, s.tabCount]).sort(), [['auto', 4], ['closed', 2]]);

      await restart(stop); // straight after the writes, with no time to settle

      await openFreshManager(driver);
      const after = await stored();
      for (const entry of before) {
        assert.deepEqual(after.find((s) => s.id === entry.id), entry, `the ${entry.source} entry is unchanged`);
      }
      assert.equal(after.filter((s) => s.source === 'closed').length, 1, 'the closed window is not archived twice');
      // Firefox itself keeps pinned tabs over a normal quit. Nothing else comes back by itself; close
      // what did, so that the restore starts from a real loss.
      const kept = (await ours([...openUrls, ...closedUrls])).flat();
      assert.ok(kept.every((t) => t.pinned), 'only pinned tabs were kept by Firefox: ' + kept.map((t) => t.url));
      await chrome(driver, `
        for (const win of Services.wm.getEnumerator('navigator:browser')) {
          for (const tab of Array.from(win.gBrowser.tabs)) {
            if (arguments[0].includes(tab.linkedBrowser.currentURI.spec)) win.gBrowser.removeTab(tab);
          }
        }`, openUrls);
      assert.deepEqual(await ours([...openUrls, ...closedUrls]), []);

      await restoreSaved('Snapshot', '4 tabs');
      const back = await ours(openUrls);
      assert.deepEqual(shape(back).sort(), savedShape.sort(), 'the same windows, tabs, order and pins');
      assert.deepEqual(back.map((w) => w.filter((t) => !t.pending).length), [1, 1], 'one loading tab per window');

      // By size: closing a kept pinned tab above can itself have archived a one-tab window.
      await restoreSaved('Closed window', '2 tabs');
      const closedBack = await ours(closedUrls);
      assert.deepEqual(shape(closedBack), [closedUrls]);
      assert.equal(closedBack[0].filter((t) => !t.pending).length, 1);
    });
  }

  it('reads what version 1.1.1 wrote when Firefox next starts, and leaves it as it was', async () => {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'storage-v1.json'), 'utf8'));
    const shift = Date.now() - 1796716000000; // the fixture's "now", so that retention keeps it all
    data.lsr_snapshots.forEach((s) => { s.time += shift; });
    await openManager(driver);
    await seedStorage(driver, data);
    await restart(STOP['after a normal restart']);

    await openFreshManager(driver);
    const ui = page(driver);
    await ui.openSnapshotPanel();
    await waitFor(async () => (await ui.$$('#snap-list .snap')).length === 3, 'all three entries to be listed');
    assert.equal(await (await ui.$('#snap-interval')).getAttribute('value'), '30', 'the settings were read');
    await chrome(driver, 'gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });',
      server.url(9001));
    await waitFor(async () => (await tabsOf()).flat().some((t) => t.url === server.url(9001)), 'a page to save');
    await inExtension(driver, "await browser.runtime.sendMessage({ type: 'lsr-snap-now' });");
    const after = await stored();
    assert.equal(after.length, 4);
    assert.equal(after.filter((s) => s.schema === 1).length, 1, 'only the new snapshot carries a schema number');
    for (const old of data.lsr_snapshots) assert.deepEqual(after.find((s) => s.id === old.id), old);
  });
});
