'use strict';
/*
 * The hint after a start that lost tabs (T-11), in a real headless Firefox on a profile that is used
 * twice. The check runs 20 seconds after the extension starts, so each case takes a while.
 * Run with the other real-Firefox tests: npm run test:e2e
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  startServer, launch, killFirefox, chrome, INSPECT_TABS, openManager, inExtension,
  toolbarTooltip, toolbarBadge, clickToolbarButton, waitFor, sleep
} = require('./helpers.js');

const AFTER_CHECK = 25000; // the 20 second wait, and some to spare

describe('the hint after a restart that lost tabs (T-11)', () => {
  let server, driver, profile, urls;

  beforeEach(async () => {
    server = await startServer();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-nap-hint-'));
    urls = Array.from({ length: 8 }, (_, i) => server.url(500 + i));
  });
  afterEach(async () => {
    if (driver) await driver.quit();
    driver = null;
    await server.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  });

  const openOnes = async () => (await chrome(driver, INSPECT_TABS)).flat().filter((t) => urls.includes(t.url));

  /** A Firefox with eight tabs that a snapshot has seen. */
  async function sessionWithASnapshot(prefs) {
    driver = await launch({ profile, prefs });
    await chrome(driver, `
      for (const url of arguments[0]) gBrowser.addTab(url, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });`, urls);
    await waitFor(async () => (await openOnes()).length === 8, 'the pages to open');
    await openManager(driver);
    await sleep(1500);
    await inExtension(driver, "await browser.runtime.sendMessage({ type: 'lsr-snap-now' });");
  }

  it('after the tabs are lost, the button says how many there were, and a click leads to them', async () => {
    const prefs = { 'browser.sessionstore.resume_from_crash': false, 'browser.startup.page': 0 };
    await sessionWithASnapshot(prefs);
    await killFirefox(driver);
    driver = null;
    driver = await launch({ profile, prefs });
    assert.equal((await openOnes()).length, 0, 'the session is gone');

    await sleep(AFTER_CHECK);
    assert.equal(await toolbarTooltip(driver), 'Tab Nap\nYour last session had 8 tabs. Click to recover.');
    assert.equal(await toolbarBadge(driver), '!');

    const before = await driver.getAllWindowHandles();
    await clickToolbarButton(driver);
    await waitFor(async () => (await driver.getAllWindowHandles()).length > before.length, 'the manager to open');
    await driver.switchTo().window((await driver.getAllWindowHandles()).find((h) => !before.includes(h)));
    await waitFor(async () => /^Snapshot.*8 tabs not open now/s.test(await driver.executeScript(
      "return document.querySelector('#recover-list .recover-item')?.textContent || ''")), 'the lost session to be offered');
    assert.equal(await toolbarBadge(driver), '', 'the hint has done its job');
    assert.match(await toolbarTooltip(driver), /Last snapshot/);
  });

  it('a normal start, with the session restored, says nothing', async () => {
    const prefs = { 'browser.startup.page': 3 }; // "Open previous windows and tabs"
    await sessionWithASnapshot(prefs);
    await driver.quit();
    driver = null;
    driver = await launch({ profile, prefs });
    await waitFor(async () => (await openOnes()).length === 8, 'Firefox to restore the session');

    await sleep(AFTER_CHECK);
    assert.doesNotMatch(await toolbarTooltip(driver), /Click to recover/);
    assert.equal(await toolbarBadge(driver), '');
  });
});
