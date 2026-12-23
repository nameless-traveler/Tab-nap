'use strict';
/*
 * Interrupted restores (T-22) in a real headless Firefox: Stop, the manager tab closed mid-restore,
 * and Firefox killed mid-restore. Each restore is held after a known number of tabs, so that the
 * interruption happens at the same point every run. Run with the other real-Firefox tests:
 * npm run test:e2e
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  startServer, launch, chrome, INSPECT_TABS, openManager, inExtension, page,
  holdTabCreation, tabCreationHeld, releaseTabCreation, waitFor, sleep
} = require('./helpers.js');

/** A session file with one closed window per entry of `sizes`; the first two tabs of each are pinned. */
function sessionOf(server, base, sizes) {
  const tab = (n, pinned) => ({ index: 1, pinned, entries: [{ url: server.url(n), title: `Tab ${n}` }] });
  const windows = sizes.map((size, w) => Array.from({ length: size }, (_, i) => base + w * 100 + i));
  const session = {
    windows: [{ selected: 1, tabs: [tab(1, false)] }],
    _closedWindows: windows.map((numbers, w) => ({
      title: `W${w + 1}`, closedAt: 1796716650685 - w, selected: 1, tabs: numbers.map((n, i) => tab(n, i < 2))
    }))
  };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tab-nap-interrupted-')), 'session.json');
  fs.writeFileSync(file, JSON.stringify(session));
  return { file, urls: windows.map((numbers) => numbers.map((n) => server.url(n))) };
}

/** In the manager page: load the file, tick its closed windows, load the first tab of each, restore. */
async function startRestore(driver, file, mode = 'window') {
  const ui = page(driver);
  await ui.loadSession(file);
  await ui.click('#sel-all');
  await driver.executeScript(`
    for (const li of document.querySelectorAll('#windows .win')) {
      if (li.querySelector('.win-name').textContent.startsWith('Open')) li.querySelector('.win-head input').click();
    }
    document.querySelector('input[name=loadMode][value=first]').click();
    document.querySelector('input[name=target][value=' + arguments[0] + ']').click();`, mode);
  await ui.click('#restore');
}

const tabsOf = (driver) => chrome(driver, INSPECT_TABS);
/** The windows that hold any of these addresses, each cut down to those tabs. */
const ours = async (driver, urls) => (await tabsOf(driver))
  .map((w) => w.filter((t) => urls.includes(t.url))).filter((w) => w.length);
const addresses = (w) => w.map((t) => t.url);
const loadedIn = (w) => w.filter((t) => !t.pending).length;
const status = (driver) => inExtension(driver, "return browser.runtime.sendMessage({ type: 'lsr-status' });");
const finished = (driver) => waitFor(async () => (await status(driver)).running === false, 'the restore to finish', 60000);

describe('interrupted restores (T-22)', () => {
  let server, driver;
  before(async () => {
    server = await startServer();
    driver = await launch();
  });
  after(async () => {
    if (driver) await driver.quit();
    if (server) await server.close();
  });

  it('Stop leaves a coherent window and a correct count', async () => {
    await openManager(driver);
    const ui = page(driver);
    const { file, urls } = sessionOf(server, 1000, [20, 6]);
    await holdTabCreation(driver, 8);
    await startRestore(driver, file);
    await waitFor(() => tabCreationHeld(driver), 'the restore to get partway');
    await ui.click('#stop');
    await releaseTabCreation(driver);
    await waitFor(async () => !(await ui.isHidden('#result')), 'the stopped restore to report');
    await sleep(800);

    const wins = await ours(driver, urls.flat());
    assert.equal(wins.length, 1, 'the second window was never opened');
    assert.deepEqual(addresses(wins[0]), urls[0].slice(0, 9), 'the first nine tabs, in order');
    assert.deepEqual(wins[0].map((t) => t.pinned), [true, true, false, false, false, false, false, false, false]);
    assert.equal(loadedIn(wins[0]), 1);
    assert.equal(await ui.text('#result-title'), 'Restore stopped');
    assert.match(await ui.text('#result-text'), /^Opened 9 tabs: 1 loading now and 8 waiting/);
    assert.equal(await ui.text('#resume'), 'Restore the rest (17 tabs)');
  });

  for (const [mode, base] of [['window', 2000], ['current', 3000]]) {
    it(`closing the manager tab does not stop the restore (target: ${mode})`, async () => {
      // One manager page stays open to hold the restore and ask about it; a second one starts it.
      await openManager(driver);
      const keeper = await driver.getWindowHandle();
      await holdTabCreation(driver, 5);
      await openManager(driver);
      const { file, urls } = sessionOf(server, base, [20, 6]);
      await startRestore(driver, file, mode);
      await driver.executeScript("document.title = 'starter'");
      await driver.switchTo().window(keeper);
      await waitFor(() => tabCreationHeld(driver), 'the restore to get partway');
      // Closed while another tab is selected: closing the selected one would make Firefox switch to
      // its neighbour, here a restored tab, which would then load as any tab does when switched to.
      await chrome(driver, `
        for (const win of Services.wm.getEnumerator('navigator:browser')) {
          for (const tab of Array.from(win.gBrowser.tabs)) if (tab.label === 'starter') win.gBrowser.removeTab(tab);
        }`);
      assert.ok(!(await tabsOf(driver)).flat().some((t) => t.label === 'starter'), 'the manager tab is closed');
      assert.equal((await status(driver)).running, true, 'still running with its manager tab gone');

      // A manager opened now picks up the progress, with a Stop button.
      await openManager(driver);
      const again = page(driver);
      await waitFor(async () => !(await again.isHidden('#busy-row')), 'the new manager to show progress');
      assert.match(await again.text('#progress-text'), / of 26 tabs/);
      assert.equal(await (await again.$('#stop')).isDisplayed(), true);

      await releaseTabCreation(driver);
      await finished(driver);
      await waitFor(async () => !(await again.isHidden('#result')), 'the new manager to show the result');
      assert.equal(await again.text('#result-title'), 'Restore finished');
      await sleep(800);
      const wins = await ours(driver, urls.flat());
      if (mode === 'window') {
        assert.deepEqual(wins.map(addresses).sort(), urls.map((u) => u).sort());
        assert.deepEqual(wins.map(loadedIn), [1, 1]);
      } else {
        assert.equal(wins.length, 1);
        assert.deepEqual([...addresses(wins[0])].sort(), urls.flat().sort(), 'every address once');
        assert.equal(loadedIn(wins[0]), 2, 'one loaded tab per restored window');
      }
    });
  }
});

describe('a Firefox killed mid-restore (T-22)', () => {
  // A profile that outlives the process, with Firefox's own crash recovery on and saving often.
  const prefs = { 'browser.sessionstore.resume_from_crash': true, 'browser.sessionstore.interval': 500 };
  let server, driver, profile;
  before(async () => {
    server = await startServer();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-nap-profile-'));
    driver = await launch({ profile, prefs });
  });
  after(async () => {
    if (driver) await driver.quit();
    if (server) await server.close();
    if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });

  it('loses no stored data, and running the restore again completes it', async () => {
    // A web page to be open, so that there is something for a snapshot to save.
    await chrome(driver, 'gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });',
      server.url(1));
    await waitFor(async () => (await tabsOf(driver)).flat().some((t) => t.url === server.url(1) && !t.pending), 'the page to open');
    await openManager(driver);
    const saved = await inExtension(driver, `
      await browser.runtime.sendMessage({ type: 'lsr-snap-now' });
      return (await browser.runtime.sendMessage({ type: 'lsr-snap-list' })).items.map((s) => s.id);`);
    assert.equal(saved.length, 1);

    const { file, urls } = sessionOf(server, 4000, [20, 6]);
    await holdTabCreation(driver, 8);
    await startRestore(driver, file);
    await waitFor(() => tabCreationHeld(driver), 'the restore to get partway');
    await sleep(4000); // long enough for Firefox to have saved its session

    const pid = (await driver.getCapabilities()).get('moz:processID');
    process.kill(pid, 'SIGKILL');
    await sleep(1500);
    await driver.quit().catch(() => {}); // there is no browser left to answer
    driver = null;
    driver = await launch({ profile, prefs });

    // Firefox's crash recovery brings the half-restored window back.
    await waitFor(async () => (await ours(driver, urls.flat())).some((w) => w.length === 9), 'Firefox to restore its session', 30000);
    await sleep(2000);
    const recovered = await ours(driver, urls.flat());
    assert.equal(recovered.length, 1);
    assert.deepEqual(addresses(recovered[0]), urls[0].slice(0, 9));

    // Nothing the extension had stored is damaged, and it can still save.
    await openManager(driver);
    const stored = await inExtension(driver, `
      const list = await browser.runtime.sendMessage({ type: 'lsr-snap-list' });
      const again = await browser.runtime.sendMessage({ type: 'lsr-snap-now' });
      return { ids: list.items.map((s) => s.id), unreadable: list.unreadable, paused: list.paused,
        error: list.health.error, ok: again.ok };`);
    assert.ok(stored.ids.includes(saved[0]), 'the snapshot taken before the crash is still there');
    assert.deepEqual([stored.unreadable, stored.paused, stored.error, stored.ok], [0, null, null, true]);

    // The same restore again, with "skip duplicates" ticked as it is by default.
    const fetched = server.pagesFetched();
    const ui = page(driver);
    await startRestore(driver, file);
    await waitFor(async () => !(await ui.isHidden('#result')), 'the second restore to finish', 60000);
    await sleep(1500);
    assert.equal(await ui.text('#result-title'), 'Restore finished');
    assert.match(await ui.text('#result-text'), /^Opened 17 tabs: 2 loading now and 15 waiting/);
    const wins = await ours(driver, urls.flat());
    assert.deepEqual(wins.flatMap(addresses).sort(), urls.flat().sort(), 'every address exactly once');
    // The half-done window stays as Firefox recovered it; the missing tabs have windows of their own.
    assert.deepEqual(wins.map((w) => w.length).sort((a, b) => a - b), [6, 9, 11]);
    assert.equal(server.pagesFetched() - fetched, 2, 'one page load for each new window');
  });
});
