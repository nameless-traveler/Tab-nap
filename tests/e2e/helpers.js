'use strict';
/*
 * Helpers for the end-to-end tests, which run the real extension in a real
 * headless Firefox. They need Firefox 142+ and geckodriver:
 *
 *   FIREFOX_BIN=/path/to/firefox GECKODRIVER=/path/to/geckodriver npm run test:e2e
 *
 * Both variables are optional; without them Selenium looks for Firefox and
 * geckodriver on the PATH (GitHub's ubuntu runners have both).
 *
 * What can be done to the real extension from a test (each helper below has a
 * comment with the details):
 *   openManager, openFreshManager   open the manager page; WebDriver cannot
 *                                   navigate to moz-extension: addresses itself
 *   launch, killFirefox             a new Firefox, optionally on a profile that outlives it; end it
 *                                   without letting it shut down
 *   inExtension, seedStorage,       run code in a manager tab, where `browser` is
 *   readStorage                     the real API; write and read the real storage.local
 *   restartExtension                browser.runtime.reload(): the background script
 *                                   starts again and reads storage, as at Firefox
 *                                   startup (the manager tab closes with it)
 *   breakStorageWrites,             make the real background page's storage.local.set
 *   fixStorageWrites                reject, as a full disk would
 *   toolbarTooltip                  the tooltip of the real toolbar button, which
 *                                   Firefox only keeps up to date once the button is
 *                                   on the toolbar, not in the extensions panel
 *   chrome                          run code in Firefox's privileged context
 *
 * The tests share one Firefox: reset what a test changes, and remember that the
 * extension's snapshot timer first fires a minute after it starts.
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Builder, By, Browser } = require('selenium-webdriver');
const firefox = require('selenium-webdriver/firefox');

const EXT = path.join(__dirname, '..', '..', 'extension');
const GECKO_ID = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8')).browser_specific_settings.gecko.id;
// A fixed internal address lets the test open the extension's own page.
const UUID = '7c1d0b5a-3f2e-4c8a-9b61-0a5e2d4f8c11';
const MANAGER_URL = `moz-extension://${UUID}/manager/manager.html`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A tiny web server for the restored tabs, counting which pages Firefox really asks for. */
async function startServer() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const n = req.url.split('/').pop();
    const body = `<!doctype html><title>Served page ${n}</title><p>page ${n}</p>`;
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    hits,
    url: (n) => `http://127.0.0.1:${port}/p/${n}`,
    /** How many different content pages (not the favicon) Firefox has fetched. */
    pagesFetched: () => hits.filter((h) => h.startsWith('/p/')).length,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

let sessionCount = 0;

/**
 * Write a Firefox-style session file with one open window and one closed window.
 * Each file gets its own name, because the tests wait for the manager to mention
 * the name of the file it has just read.
 */
function writeSession(server, closedTabs, openTabs = 3) {
  const tab = (n, title, pinned) => {
    const t = { entries: [{ url: server.url(n), title }], index: 1 };
    if (pinned) t.pinned = true;
    return t;
  };
  const session = {
    windows: [{ tabs: Array.from({ length: openTabs }, (_, i) => tab(900 + i, `Open ${i}`)), selected: 1 }],
    _closedWindows: [{
      title: 'Big', closedAt: 1796716650685, selected: 5,
      tabs: closedTabs.map(([n, title, pinned]) => tab(n, title, pinned))
    }]
  };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tab-nap-')), `session-${++sessionCount}.json`);
  fs.writeFileSync(file, JSON.stringify(session));
  return file;
}

/**
 * A new headless Firefox with the extension installed. `profile` names a directory to use in place
 * of a throwaway one, so that a second launch finds what the first left; `prefs` sets preferences.
 */
async function launch({ profile, prefs = {}, extension = EXT } = {}) {
  process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = '1'; // lets the test look at real tabs
  const options = new firefox.Options();
  options.addArguments('-headless');
  if (profile) options.addArguments('-profile', profile);
  for (const [name, value] of Object.entries(prefs)) options.setPreference(name, value);
  if (process.env.FIREFOX_BIN) options.setBinary(process.env.FIREFOX_BIN);
  options.setPreference('extensions.webextensions.uuids', JSON.stringify({ [GECKO_ID]: UUID }));
  let builder = new Builder().forBrowser(Browser.FIREFOX).setFirefoxOptions(options);
  if (process.env.GECKODRIVER) builder = builder.setFirefoxService(new firefox.ServiceBuilder(process.env.GECKODRIVER));
  const driver = await builder.build();
  await driver.installWebExtension(extension, { permanent: false });
  return driver;
}

/** Kill the Firefox process outright, as a crash would, and clear up its driver. */
async function killFirefox(driver) {
  const pid = (await driver.getCapabilities()).get('moz:processID');
  process.kill(pid, 'SIGKILL');
  await sleep(1500);
  await driver.quit().catch(() => {}); // there is no browser left to answer
}

/** Run a script in Firefox's privileged (chrome) context, e.g. to look at the real tab bar. */
async function chrome(driver, script, ...args) {
  await driver.setContext(firefox.Context.CHROME);
  try {
    return await driver.executeScript(script, ...args);
  } finally {
    await driver.setContext(firefox.Context.CONTENT);
  }
}

/** Every browser window as a list of its real tabs. `pending` is Firefox's word for "not loaded". */
const INSPECT_TABS = `
  const out = [];
  for (const win of Services.wm.getEnumerator('navigator:browser')) {
    out.push(Array.from(win.gBrowser.tabs).map((t) => {
      let url = '';
      try { url = t.linkedBrowser.currentURI.spec; } catch (e) { url = 'ERROR ' + e; }
      return { pending: t.hasAttribute('pending'), pinned: t.pinned, label: t.label, url };
    }));
  }
  return out;`;

/** WebDriver may not navigate to moz-extension: addresses, so open the page from the privileged side. */
async function openManager(driver) {
  const before = await driver.getAllWindowHandles();
  await chrome(driver, `
    const t = gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
    gBrowser.selectedTab = t;`, MANAGER_URL);
  const handle = await waitFor(async () => (await driver.getAllWindowHandles()).find((h) => !before.includes(h)), 'the manager tab to open');
  await driver.switchTo().window(handle);
  // The tab exists before its page does. A script run during the load is lost with the document it
  // ran in ("Document was unloaded", or no result at all), so wait for the page itself.
  await waitFor(() => driver.executeScript(
    "return location.href === arguments[0] && document.readyState === 'complete' && typeof browser === 'object';", MANAGER_URL),
  'the manager page to load');
}

/**
 * Run an async function body inside the manager page, where `browser` is the real extension API
 * (storage.local included). Values passed after `body` arrive as `args`; the body's return value comes back.
 */
async function inExtension(driver, body, ...args) {
  const r = await driver.executeAsyncScript(
    'const done = arguments[arguments.length - 1]; const args = Array.from(arguments).slice(0, -1);' +
    '(async () => {' + body + '})().then((value) => done({ value }), (e) => done({ error: String(e) }));', ...args);
  if (r.error) throw new Error('In the extension page: ' + r.error);
  return r.value;
}

/** Write to / read from the extension's real storage.local. */
const seedStorage = (driver, items) => inExtension(driver, 'await browser.storage.local.set(args[0]);', items);
const readStorage = (driver, keys) => inExtension(driver, 'return await browser.storage.local.get(args[0]);', keys);

/**
 * Make the real background page's storage.local.set reject, as a full disk would. Everything else is
 * real: the alarms, the messages, the page. The manager page's own storage is not affected.
 */
const breakStorageWrites = (driver, message) => inExtension(driver, `
  const bg = await browser.runtime.getBackgroundPage();
  if (!bg.__realSet) bg.__realSet = bg.browser.storage.local.set;
  bg.browser.storage.local.set = async () => { throw new Error(args[0]); };`, message);

const fixStorageWrites = (driver) => inExtension(driver, `
  const bg = await browser.runtime.getBackgroundPage();
  if (bg.__realSet) { bg.browser.storage.local.set = bg.__realSet; delete bg.__realSet; }`);

/**
 * Make the real background page's tabs.create wait once it has made `count` tabs, so a test can act
 * (press Stop, say) at a known point in a restore. releaseTabCreation lets it carry on.
 */
const holdTabCreation = (driver, count) => inExtension(driver, `
  const bg = await browser.runtime.getBackgroundPage();
  const api = bg.browser.tabs;
  const real = api.create;
  let left = args[0];
  let open;
  const gate = new bg.Promise((resolve) => { open = resolve; });
  bg.__release = () => { api.create = real; delete bg.__release; delete bg.__held; open(); };
  bg.__held = false;
  api.create = async (props) => {
    const tab = await real.call(api, props);
    if (--left === 0) { bg.__held = true; await gate; }
    return tab;
  };`, count);
const tabCreationHeld = (driver) => inExtension(driver, 'return (await browser.runtime.getBackgroundPage()).__held === true;');
const releaseTabCreation = (driver) => inExtension(driver, 'const bg = await browser.runtime.getBackgroundPage(); if (bg.__release) bg.__release();');

/** Firefox's id for the extension's toolbar button (its add-on id with anything but letters, digits, _ and - turned into _). */
const BUTTON_ID = GECKO_ID.toLowerCase().replace(/[^a-z0-9_-]/g, '_') + '-browser-action';

/**
 * The tooltip of the real toolbar button, or null while Firefox is still building it. Firefox only keeps
 * the button of a hidden panel up to date lazily, so the button is first moved onto the toolbar, where the
 * tooltip follows browserAction.setTitle. The title is applied to the button inside the toolbar item that
 * carries the extension's id, and that button is what Firefox shows the tooltip of, so that is what is read.
 */
async function toolbarTooltip(driver) {
  await chrome(driver, "if (CustomizableUI.getPlacementOfWidget(arguments[0]).area !== 'nav-bar') CustomizableUI.addWidgetToArea(arguments[0], 'nav-bar');", BUTTON_ID);
  return chrome(driver, "const n = document.getElementById(arguments[0]); const b = n && n.querySelector('toolbarbutton.webextension-browser-action'); return b ? b.getAttribute('tooltiptext') : null;", BUTTON_ID);
}

/** The badge on the real toolbar button ('' when there is none). Call toolbarTooltip first. */
const toolbarBadge = (driver) => chrome(driver,
  "return document.getElementById(arguments[0]).querySelector('toolbarbutton.webextension-browser-action').getAttribute('badge') || '';", BUTTON_ID);
const clickToolbarButton = (driver) => chrome(driver,
  "document.getElementById(arguments[0]).querySelector('toolbarbutton.webextension-browser-action').click();", BUTTON_ID);

const SUMMARY_READY = /^Saved snapshots \(/;

/** A new manager tab, once the background page has answered (the summary then shows a count). */
async function openFreshManager(driver, ms = 20000) {
  await openManager(driver);
  await waitFor(async () => SUMMARY_READY.test(await driver.executeScript("return document.querySelector('#snaps-summary').textContent")),
    'the background page to answer', ms);
}

/**
 * Restart the extension's background script, as Firefox does at startup, so it reads whatever is in
 * storage now. The manager tab closes with it, so this opens a new one. A manager opened before the
 * new background page is listening shows no count, so that tab is closed and another is tried.
 */
async function restartExtension(driver) {
  const old = await driver.getWindowHandle();
  await inExtension(driver, 'setTimeout(() => browser.runtime.reload(), 50);');
  await waitFor(async () => !(await driver.getAllWindowHandles()).includes(old), 'the extension to unload');
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await openFreshManager(driver, 3000);
      return;
    } catch (e) {
      const handles = await driver.getAllWindowHandles();
      if (handles.length > 1) await driver.close();
      await driver.switchTo().window((await driver.getAllWindowHandles())[0]);
    }
  }
  throw new Error('The extension did not come back after a restart');
}

async function waitFor(condition, what, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const value = await condition();
      if (value) return value;
    } catch (e) {
      /* not ready yet */
    }
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await sleep(150);
  }
}

/** Small helpers for driving the manager page like a person. */
function page(driver) {
  const $ = (sel) => driver.findElement(By.css(sel));
  const api = {
    $,
    $$: (sel) => driver.findElements(By.css(sel)),
    text: async (sel) => (await $(sel)).getText(),
    /** textContent also works inside a collapsed <details>, which getText() skips. */
    content: (sel) => driver.executeScript('return document.querySelector(arguments[0]).textContent', sel),
    isHidden: async (sel) => (await (await $(sel)).getAttribute('hidden')) !== null,
    click: async (el) => {
      const element = typeof el === 'string' ? await $(el) : el;
      await driver.executeScript("arguments[0].scrollIntoView({ block: 'center' })", element);
      await element.click();
    },
    /** Give the manager a session file and wait until it has been read. */
    async loadSession(file) {
      await driver.executeScript("document.querySelector('#file').classList.remove('visually-hidden')");
      await $('#file').sendKeys(file);
      await waitFor(async () => (await api.text('#source-note')).includes(path.basename(file)), 'the session file to be read');
    },
    async tickOnlyTheClosedWindow() {
      await api.click('#sel-none');
      for (const li of await api.$$('#windows .win')) {
        if ((await li.findElement(By.css('.win-name')).getText()).startsWith('Closed')) {
          await api.click(await li.findElement(By.css('.win-head input')));
          return;
        }
      }
      throw new Error('no closed window listed');
    },
    async restoreAndWait() {
      await driver.executeScript("document.querySelector('#result').hidden = true");
      await api.click('#restore');
      await waitFor(async () => !(await api.isHidden('#result')), 'the restore to finish', 120000);
    },
    async openSnapshotPanel() {
      if (!(await (await $('#snaps')).getAttribute('open'))) await api.click('#snaps-summary');
      await sleep(600);
    }
  };
  return api;
}

module.exports = {
  startServer, writeSession, launch, killFirefox, chrome, INSPECT_TABS, openManager, openFreshManager, restartExtension,
  inExtension, seedStorage, readStorage, breakStorageWrites, fixStorageWrites, toolbarTooltip, toolbarBadge, clickToolbarButton,
  holdTabCreation, tabCreationHeld, releaseTabCreation, BUTTON_ID,
  waitFor, page, sleep
};
