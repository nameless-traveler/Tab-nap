'use strict';
/*
 * Large sessions (T-20) in a real headless Firefox. Each case restores closed windows from a session
 * file and checks every window's tab count, that exactly one tab per window loaded, and that the
 * manager page kept running. It prints how long it took and how big the data was.
 *
 * Run it with: npm run test:scale
 * Other sizes, as tabs/windows:  SCALE=10000/20 npm run test:scale
 *
 * Firefox adds a tab more slowly the more tabs its window already has, so the time grows with the
 * square of the window size. One window of 3,000 or 10,000 tabs can take a very long time.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer, launch, chrome, INSPECT_TABS, openManager, inExtension, page, sleep } = require('./helpers.js');

const CASES = (process.env.SCALE || '1000/1,3000/6').split(',').map((c) => c.split('/').map(Number));
const STALLED_MS = 120000; // fail if the progress bar does not move for this long
const FROZEN_MS = 2000; // the longest the manager page may go without running a timer

function writeLargeSession(server, windows, perWindow) {
  const tab = (n) => ({ index: 1, entries: [{ url: server.url(n), title: `Scale tab number ${n} with a title of ordinary length` }] });
  const session = {
    windows: [{ selected: 1, tabs: [tab(1)] }],
    _closedWindows: Array.from({ length: windows }, (_, w) => ({
      title: `Large ${w + 1}`, closedAt: 1796716650685 - w, selected: 1,
      tabs: Array.from({ length: perWindow }, (_, i) => tab(100000 + w * perWindow + i))
    }))
  };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tab-nap-scale-')), 'large-session.json');
  fs.writeFileSync(file, JSON.stringify(session));
  return file;
}

describe('large sessions (T-20)', () => {
  for (const [total, windows] of CASES) {
    const perWindow = total / windows;

    it(`restores ${total} tabs in ${windows} window(s), one tab loading in each`, async (t) => {
      assert.ok(Number.isInteger(perWindow) && perWindow > 0, 'SCALE is tabs/windows, and they must divide evenly');
      const server = await startServer();
      let driver;
      try {
        driver = await launch();
        await driver.manage().setTimeouts({ script: 600000 });
        await openManager(driver);
        const ui = page(driver);
        // A heartbeat for freezes, and a note of how big the restore message is.
        await driver.executeScript(`
          window.__gap = 0;
          let last = performance.now();
          setInterval(() => { const now = performance.now(); window.__gap = Math.max(window.__gap, now - last); last = now; }, 50);
          const send = browser.runtime.sendMessage.bind(browser.runtime);
          browser.runtime.sendMessage = (m) => {
            if (m.type === 'lsr-restore') window.__bytes = new TextEncoder().encode(JSON.stringify(m)).length;
            return send(m);
          };`);
        await ui.loadSession(writeLargeSession(server, windows, perWindow));
        await ui.click('#sel-all');
        await driver.executeScript(`
          // Leave the session's one "open" window out, so only the large ones are restored.
          for (const li of document.querySelectorAll('#windows .win')) {
            if (li.querySelector('.win-name').textContent.startsWith('Open')) li.querySelector('.win-head input').click();
          }`);

        const before = server.pagesFetched();
        const start = Date.now();
        await ui.click('#restore');
        let moved = Date.now();
        let progress = '';
        while (await ui.isHidden('#result')) {
          const now = await driver.executeScript("return document.querySelector('#progress-text').textContent");
          if (now !== progress) { progress = now; moved = Date.now(); }
          assert.ok(Date.now() - moved < STALLED_MS, 'the restore stalled at: ' + progress);
          await sleep(500);
        }
        const seconds = (Date.now() - start) / 1000;
        const gap = Math.round(await driver.executeScript('return window.__gap'));
        const bytes = await driver.executeScript('return window.__bytes');
        await sleep(2000);

        assert.equal(await ui.text('#result-title'), 'Restore finished');
        const restored = (await chrome(driver, INSPECT_TABS)).filter((w) => w.some((tab) => /\/1\d{5}$/.test(tab.url)));
        assert.deepEqual(restored.map((w) => w.length), Array(windows).fill(perWindow), 'tabs per window');
        assert.deepEqual(restored.map((w) => w.filter((tab) => !tab.pending).length), Array(windows).fill(1), 'one loaded tab per window');
        assert.equal(server.pagesFetched() - before, windows, 'one page load per window');
        assert.ok(gap < FROZEN_MS, `the manager page froze for ${gap} ms`);

        const snap = await inExtension(driver, `
          const t = performance.now();
          const res = await browser.runtime.sendMessage({ type: 'lsr-snap-now' });
          const ms = Math.round(performance.now() - t);
          const { lsr_snapshots } = await browser.storage.local.get('lsr_snapshots');
          return { ok: res.ok, ms, tabs: lsr_snapshots[0].tabCount, bytes: new TextEncoder().encode(JSON.stringify(lsr_snapshots[0])).length };`);
        assert.equal(snap.ok, true);
        assert.ok(snap.tabs >= total, 'the snapshot holds every restored tab');

        t.diagnostic(`restore ${seconds.toFixed(1)} s; longest manager freeze ${gap} ms; restore message ${bytes} bytes; ` +
          `snapshot of ${snap.tabs} tabs: ${snap.bytes} bytes in ${snap.ms} ms`);
      } finally {
        if (driver) await driver.quit();
        await server.close();
      }
    });
  }
});
