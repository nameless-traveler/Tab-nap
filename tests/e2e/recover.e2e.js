'use strict';
/*
 * The Recover view (T-10) in a real headless Firefox, including the recovery drill: a lost window
 * comes back in three clicks or fewer from the toolbar. Run with: npm run test:e2e
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, launch, chrome, INSPECT_TABS, openManager, inExtension, page, waitFor, sleep } = require('./helpers.js');

const BUTTON_ID = 'lazy-session-restore_example_com-browser-action';

describe('the Recover view (T-10)', () => {
  let server, driver;
  before(async () => {
    server = await startServer();
    driver = await launch();
  });
  after(async () => {
    if (driver) await driver.quit();
    if (server) await server.close();
  });

  const tabsOf = () => chrome(driver, INSPECT_TABS);
  const ours = async (urls) => (await tabsOf()).map((w) => w.filter((t) => urls.includes(t.url))).filter((w) => w.length);
  const cardTexts = () => driver.executeScript(
    "return [...document.querySelectorAll('#recover-list .recover-item')].map((c) => c.textContent)");
  const restoreButton = () => driver.findElement({ css: '#recover-list .recover-item button' });
  const urlsFrom = (base) => [0, 1, 2].map((i) => server.url(base + i));

  /** Open a window with these pages (the first pinned), using the manager page's extension APIs. */
  async function openWindow(urls) {
    const id = await inExtension(driver, `
      const [first, ...rest] = args[0];
      const win = await browser.windows.create({ url: first });
      await browser.tabs.update(win.tabs[0].id, { pinned: true });
      for (const url of rest) await browser.tabs.create({ windowId: win.id, url, active: false });
      return win.id;`, urls);
    await waitFor(async () => (await ours(urls)).flat().length === urls.length, 'the pages to open');
    await sleep(1000); // for the titles
    return id;
  }
  const closeWindow = (id) => inExtension(driver, 'await browser.windows.remove(args[0]);', id);

  async function assertBack(urls, pinned = [true, false, false]) {
    await waitFor(async () => (await driver.executeScript("return document.querySelector('#result').hidden")) === false, 'the restore to finish');
    await sleep(1500);
    const wins = await ours(urls);
    assert.equal(wins.length, 1);
    assert.deepEqual(wins[0].map((t) => t.url), urls, 'every tab, in order');
    assert.deepEqual(wins[0].map((t) => t.pinned), pinned);
    assert.equal(wins[0].filter((t) => !t.pending).length, 1, 'one loading tab');
  }

  it('drill: a closed window comes back in three clicks from the toolbar', async () => {
    const urls = urlsFrom(100);
    const home = await driver.getWindowHandle();
    await openManager(driver);
    const id = await openWindow(urls);
    // As the automatic snapshot would have by now. It is what knows which tab was pinned.
    await inExtension(driver, "await browser.runtime.sendMessage({ type: 'lsr-snap-now' });");
    await closeWindow(id);
    await driver.close(); // no manager is open when the drill starts
    await driver.switchTo().window(home);
    const handles = await driver.getAllWindowHandles();

    let clicks = 0;
    // Click 1: the extensions menu, where Firefox puts a new add-on's button.
    await chrome(driver, "document.getElementById('unified-extensions-button').click();");
    clicks++;
    await waitFor(() => chrome(driver, "return !!document.getElementById(arguments[0])?.querySelector('toolbarbutton');", BUTTON_ID), 'the menu to open');
    // Click 2: Tab Nap.
    await chrome(driver, "document.getElementById(arguments[0]).querySelector('toolbarbutton').click();", BUTTON_ID);
    clicks++;
    await waitFor(async () => (await driver.getAllWindowHandles()).length > handles.length, 'the manager to open');
    await driver.switchTo().window((await driver.getAllWindowHandles()).find((h) => !handles.includes(h)));
    await waitFor(async () => (await cardTexts()).length > 0, 'the closed window to be offered');

    // The preview is there to check, without scrolling.
    const first = (await cardTexts())[0];
    assert.match(first, /Closed window.*1 window, 3 tabs not open now.*Served page 100/s);
    assert.equal(await driver.executeScript(
      "return document.querySelector('#recover-list .recover-item').getBoundingClientRect().bottom <= innerHeight;"), true);

    // Click 3: Restore.
    await (await restoreButton()).click();
    clicks++;
    await assertBack(urls);
    assert.equal(clicks, 3);
    await waitFor(async () => !(await cardTexts()).some((t) => t.includes('Served page 100')), 'the entry to go once it is open');
  });

  it('an open manager offers a window as soon as it is closed, unpinned if no snapshot saw it', async () => {
    const urls = urlsFrom(200);
    await openManager(driver);
    const id = await openWindow(urls);
    assert.ok(!(await cardTexts()).some((t) => t.includes('Served page 200')));
    await closeWindow(id);
    await waitFor(async () => (await cardTexts()).some((t) => t.includes('Served page 200')), 'the new entry');
    // Firefox's own list reports no pins for a closed window, and no snapshot holds this one.
    await (await restoreButton()).click();
    await assertBack(urls, [false, false, false]);
  });

  it('falls back to a snapshot when Firefox has forgotten the window', async () => {
    const urls = urlsFrom(300);
    await openManager(driver);
    const id = await openWindow(urls);
    await inExtension(driver, "await browser.runtime.sendMessage({ type: 'lsr-snap-now' });");
    await closeWindow(id);
    await waitFor(async () => (await cardTexts()).length > 0 && /Closed window/.test((await cardTexts())[0]), 'the closed window');
    // Forget it in Firefox, and drop Tab Nap's copy of the closed window once it has been made.
    await sleep(5000);
    await inExtension(driver, `
      for (const s of await browser.sessions.getRecentlyClosed()) {
        if (s.window) await browser.sessions.forgetClosedWindow(s.window.sessionId);
      }
      for (const s of (await browser.runtime.sendMessage({ type: 'lsr-snap-list' })).items) {
        if (s.source === 'closed') await browser.runtime.sendMessage({ type: 'lsr-snap-delete', id: s.id });
      }`);
    await openManager(driver);
    await waitFor(async () => (await cardTexts()).some((t) => /^Snapshot.*Served page 300/s.test(t)), 'the snapshot entry');
    assert.match((await cardTexts())[0], /^Snapshot.*3 tabs not open now/s, 'only what is missing from it');
    await (await restoreButton()).click();
    await assertBack(urls);
  });
});
