'use strict';
/*
 * Addresses that cannot be restored (T-23), in a real headless Firefox.
 * Run with the other real-Firefox tests: npm run test:e2e
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer, launch, chrome, INSPECT_TABS, openManager, inExtension, page, waitFor, sleep } = require('./helpers.js');

const about = 'Firefox does not let extensions open about: pages';
const file = 'Firefox does not let extensions open file: pages';
const refused = (s) => `Firefox does not let extensions open ${s}: addresses`;
const unsupported = (s) => `Tab Nap does not restore ${s}: addresses`;
const invalid = 'not a valid address';
const bare = 'address has no scheme';

const BAD = {
  'about:config': about,
  'about:support': about,
  'file:///etc/hosts': file,
  'data:text/html,hi': refused('data'),
  'javascript:alert(1)': refused('javascript'),
  'chrome://browser/content/browser.xhtml': refused('chrome'),
  'resource://gre/modules/x.mjs': refused('resource'),
  'blob:https://example.invalid/x': refused('blob'),
  'ws://example.invalid/': refused('ws'),
  'wss://example.invalid/': refused('wss'),
  'view-source:https://example.invalid/': unsupported('view-source'),
  'mailto:a@example.invalid': unsupported('mailto'),
  'moz-extension://00000000-0000-0000-0000-000000000000/a.html': unsupported('moz-extension'),
  'http://': invalid,
  'https://[bad': invalid,
  'http://exa mple.com/': invalid,
  'http://%/': invalid,
  'https://example.invalid:99999/': invalid,
  'http:one.example': invalid,
  'localhost:8080/x': bare,
  'not a url': bare,
  'example.invalid/page': bare
};

describe('invalid and inaccessible addresses (T-23)', () => {
  let server, driver;
  before(async () => {
    server = await startServer();
    driver = await launch();
    await openManager(driver);
  });
  after(async () => {
    if (driver) await driver.quit();
    if (server) await server.close();
  });

  it('claims that Firefox refuses a scheme only where it does', async () => {
    const claimed = Object.keys(BAD).filter((u) => BAD[u].startsWith('Firefox does not let'));
    const opened = await inExtension(driver, `
      const made = [];
      for (const url of args[0]) {
        try { await browser.tabs.remove((await browser.tabs.create({ url, active: false })).id); made.push(url); }
        catch (e) { /* refused, as claimed */ }
      }
      return made;`, claimed);
    assert.deepEqual(opened, []);
  });

  it('restores everything else and lists each skipped address with its reason', async () => {
    const good = [1, 2, 3, 4].map((n) => server.url(n));
    const bad = Object.keys(BAD);
    const tab = (url) => ({ index: 1, entries: [{ url, title: url }] });
    const session = {
      windows: [
        // A broken web address first: it is the one chosen to load, so the next one has to take over.
        { selected: 1, tabs: ['https://[bad', good[0], ...bad.filter((u) => u !== 'https://[bad'), good[1], good[2]].map(tab) },
        // A window with nothing that can be opened must not leave an empty window behind.
        { selected: 1, tabs: bad.map(tab) },
        { selected: 1, tabs: [tab(good[3])] }
      ]
    };
    const sessionFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tab-nap-bad-')), 'session.json');
    fs.writeFileSync(sessionFile, JSON.stringify(session));

    const windowsBefore = (await chrome(driver, INSPECT_TABS)).length;
    const fetched = server.pagesFetched();
    const ui = page(driver);
    await ui.loadSession(sessionFile);
    await ui.click('#sel-all');
    await driver.executeScript(`
      document.querySelector('input[name=loadMode][value=first]').click();
      const skip = document.querySelector('#skip-open');
      if (skip.checked) skip.click(); // so that an address in both windows is judged both times`);
    await ui.click('#restore');
    await waitFor(async () => !(await ui.isHidden('#result')), 'the restore to finish');
    await sleep(1500);

    const wins = await chrome(driver, INSPECT_TABS);
    assert.equal(wins.length - windowsBefore, 2, 'no window for the group with nothing to open');
    const restored = wins.slice(windowsBefore);
    assert.deepEqual(restored.map((w) => w.map((t) => t.url)), [good.slice(0, 3), [good[3]]]);
    assert.deepEqual(restored.map((w) => w.filter((t) => !t.pending).length), [1, 1], 'one loading tab per window');
    assert.equal(server.pagesFetched() - fetched, 2);

    const listed = await driver.executeScript(`
      return [...document.querySelectorAll('#skipped-reasons > li')].map((li) =>
        [li.firstChild.textContent.replace(/^\\d+ × /, ''), [...li.querySelectorAll('li')].map((x) => x.textContent)]);`);
    const pairs = listed.flatMap(([reason, urls]) => urls.map((u) => `${u} -> ${reason}`)).sort();
    assert.deepEqual(pairs, bad.flatMap((u) => Array(2).fill(`${u} -> ${BAD[u]}`)).sort());
    assert.equal(await (await ui.$('#skipped-box')).isDisplayed(), true);
  });
});
