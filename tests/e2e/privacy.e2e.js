'use strict';
/*
 * Privacy controls (T-07) in a real headless Firefox: what the never-save list, Pause and Delete all
 * leave behind in storage. Run with: npm run test:e2e
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  startServer, launch, openManager, openFreshManager, inExtension, readStorage, restartExtension, page, waitFor, sleep
} = require('./helpers.js');

describe('privacy controls (T-07)', () => {
  let server, driver, ui;
  before(async () => {
    server = await startServer();
    driver = await launch();
    await openManager(driver);
  });
  after(async () => {
    if (driver) await driver.quit();
    if (server) await server.close();
  });

  /** Open the manager's snapshot panel. */
  async function panel() {
    await openFreshManager(driver);
    ui = page(driver);
    await ui.openSnapshotPanel();
  }
  beforeEach(panel);

  const saved = async () => ((await readStorage(driver, 'lsr_snapshots')).lsr_snapshots || [])
    .flatMap((s) => s.windows.flatMap((w) => w.tabs.map((t) => `${s.source} ${t.url}`))).sort();
  const closedOnes = async () => (await saved()).filter((s) => s.startsWith('closed '));
  /** Open a window with these pages, close it, and give the archive time to look. */
  async function openAndClose(...urls) {
    await inExtension(driver, `
      const win = await browser.windows.create({ url: args[0] });
      await new Promise((r) => setTimeout(r, 2000));
      await browser.windows.remove(win.id);
      await new Promise((r) => setTimeout(r, 2500));`, urls);
  }
  async function deleteAll() {
    await waitFor(async () => (await ui.$('#snap-clear')).isEnabled(), 'something to delete');
    await ui.click('#snap-clear');
    await waitFor(async () => { await driver.switchTo().alert(); return true; }, 'the question');
    await (await driver.switchTo().alert()).accept();
    await waitFor(async () => (await saved()).length === 0, 'everything to be deleted');
  }

  it('leaves listed hosts out of snapshots and the closed-window archive', async () => {
    const kept = server.url(1);
    const hidden = server.url(2).replace('127.0.0.1', 'localhost');
    await (await ui.$('.exclude summary')).click();
    await (await ui.$('#exclude-list')).sendKeys('localhost');
    await ui.click('#exclude-save');
    await waitFor(async () => (await ui.text('#exclude-status')) === '1 address saved.', 'the list to be saved');

    await openAndClose(kept, hidden);
    await openAndClose(server.url(3).replace('127.0.0.1', 'localhost'));
    await inExtension(driver, `
      await browser.windows.create({ url: args[0] });
      await new Promise((r) => setTimeout(r, 2000));
      await browser.runtime.sendMessage({ type: 'lsr-snap-now' });`, [kept, hidden]);
    const all = await saved();
    assert.ok(all.includes('auto ' + kept) && all.includes('closed ' + kept), all.join(', '));
    assert.ok(!all.some((s) => s.includes('//localhost')), all.join(', '));
    assert.equal((await readStorage(driver, 'lsr_snapshots')).lsr_snapshots.filter((s) => s.source === 'closed').length, 1,
      'a window of only listed pages is not saved');
  });

  it('keeps deleted windows deleted when the next one closes', async () => {
    await openAndClose(server.url(10));
    assert.ok((await closedOnes()).includes('closed ' + server.url(10)));
    await panel();
    await deleteAll();
    await openAndClose(server.url(11));
    assert.deepEqual(await closedOnes(), ['closed ' + server.url(11)]);
  });

  it('saves nothing closed during a pause, then or later', async () => {
    await ui.click('#pause-restart');
    await waitFor(async () => /until Firefox restarts/.test(await ui.text('#pause-state')), 'the pause');
    const before = await saved();
    await openAndClose(server.url(20));
    assert.deepEqual(await saved(), before);

    await panel();
    await ui.click('#pause-resume');
    await waitFor(async () => (await ui.text('#pause-state')) === '', 'saving to resume');
    await openAndClose(server.url(21));
    const after = await closedOnes();
    assert.ok(after.includes('closed ' + server.url(21)));
    assert.ok(!after.includes('closed ' + server.url(20)));
  });

  it('a restart ends a pause "until Firefox restarts", and not an hour-long one', async () => {
    const pauseState = async (button) => {
      await ui.click(button);
      await sleep(500);
      await restartExtension(driver);
      await panel();
      await sleep(1000);
      return ui.text('#pause-state');
    };
    assert.equal(await pauseState('#pause-restart'), '');
    assert.match(await pauseState('#pause-hour'), /^Paused until /);
    await ui.click('#pause-resume');
  });
});
