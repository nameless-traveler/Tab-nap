'use strict';
/*
 * The first-run notice (T-04) in a real headless Firefox. Run with: npm run test:e2e
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  startServer, launch, chrome, openManager, openFreshManager, inExtension, seedStorage, readStorage,
  restartExtension, page, waitFor, sleep
} = require('./helpers.js');

describe('the first-run notice (T-04)', () => {
  let server, driver;
  beforeEach(async () => {
    server = await startServer();
    driver = await launch();
    await chrome(driver, 'gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });',
      server.url(1));
    await sleep(1000);
    await openManager(driver);
  });
  afterEach(async () => {
    if (driver) await driver.quit();
    if (server) await server.close();
  });

  const shown = async (sel) => (await page(driver).$(sel)).isDisplayed();
  const stored = () => readStorage(driver, ['lsr_settings', 'lsr_snapshots']);
  const snapNow = () => inExtension(driver, "await browser.runtime.sendMessage({ type: 'lsr-snap-now' });");
  const gone = () => waitFor(async () => !(await shown('#first-run')), 'the notice to go');
  /** Close a window with a page in it, and give the archive time to see it. */
  async function closeAWindow() {
    await inExtension(driver, `
      const win = await browser.windows.create({ url: args[0] });
      await new Promise((r) => setTimeout(r, 2000));
      await browser.windows.remove(win.id);
      await new Promise((r) => setTimeout(r, 3000));`, server.url(2));
  }

  it('is there on a new install, with the shortcut Firefox really has', async () => {
    await waitFor(() => shown('#first-run'), 'the notice');
    assert.equal((await stored()).lsr_settings.notice, 'new');
    assert.equal(await page(driver).text('#first-run-key'), 'Alt+Shift+N');
    assert.match(await page(driver).text('#first-run-saved'), /also deletes anything saved so far/);
  });

  it('Turn off: nothing saved is left, nothing more is saved, and it stays gone', async () => {
    await waitFor(() => shown('#first-run'), 'the notice');
    await snapNow();
    assert.equal((await stored()).lsr_snapshots.length, 1);

    await page(driver).click('#first-run-off');
    await gone();
    await closeAWindow();
    // No timer is left to take another.
    assert.equal(await inExtension(driver, 'return (await browser.alarms.getAll()).length;'), 0);
    const after = await stored();
    assert.deepEqual(after.lsr_snapshots, []);
    assert.deepEqual([after.lsr_settings.snapshots, after.lsr_settings.notice], [false, 'answered']);

    await openFreshManager(driver);
    await sleep(1000);
    assert.equal(await shown('#first-run'), false);
  });

  it('Keep snapshots: what was saved stays, saving goes on, and it stays gone', async () => {
    await waitFor(() => shown('#first-run'), 'the notice');
    await snapNow();
    await page(driver).click('#first-run-keep');
    await gone();
    await closeAWindow();
    const after = await stored();
    assert.deepEqual(after.lsr_snapshots.map((s) => s.source).sort(), ['auto', 'closed']);
    assert.deepEqual([after.lsr_settings.snapshots, after.lsr_settings.notice], [true, 'answered']);

    await restartExtension(driver);
    await openFreshManager(driver);
    await sleep(1000);
    assert.equal(await shown('#first-run'), false);
  });

  it('Turn off leaves history from before the notice existed', async () => {
    const old = {
      schema: 1, id: 'from-before', time: Date.now() - 60000, source: 'auto', sig: 'a', tabCount: 1,
      windows: [{ kind: 'open', label: 'Window 1', tabs: [{ url: server.url(3), title: 'Old' }] }]
    };
    // As version 1.1.1 left it: snapshots, and no stored settings.
    await inExtension(driver, "await browser.storage.local.remove('lsr_settings');");
    await seedStorage(driver, { lsr_snapshots: [old] });
    await restartExtension(driver);
    await openFreshManager(driver);
    await waitFor(() => shown('#first-run'), 'the notice');
    assert.match(await page(driver).text('#first-run-saved'), /already saved stays/);

    await page(driver).click('#first-run-off');
    await gone();
    const after = await stored();
    assert.ok(after.lsr_snapshots.some((s) => s.id === 'from-before'));
    assert.equal(after.lsr_settings.snapshots, false);
  });
});
