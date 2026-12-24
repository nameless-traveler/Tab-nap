'use strict';
/*
 * Finding the extension again (T-12), in a real headless Firefox. Run with: npm run test:e2e
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Key } = require('selenium-webdriver');
const firefox = require('selenium-webdriver/firefox');
const { launch, chrome, BUTTON_ID, waitFor } = require('./helpers.js');

describe('finding Tab Nap again (T-12)', () => {
  let driver;
  before(async () => { driver = await launch(); });
  after(async () => { if (driver) await driver.quit(); });

  const managers = () => chrome(driver, `
    let n = 0;
    for (const win of Services.wm.getEnumerator('navigator:browser')) {
      for (const tab of win.gBrowser.tabs) if (tab.linkedBrowser.currentURI.spec.endsWith('manager/manager.html')) n++;
    }
    return n;`);

  it('a new install puts the button on the toolbar, where its badge can be seen', async () => {
    assert.equal(await chrome(driver, 'return CustomizableUI.getPlacementOfWidget(arguments[0]).area;', BUTTON_ID), 'nav-bar');
  });

  it('Firefox itself does nothing with Alt+Shift+N', async () => {
    const taken = await chrome(driver, `
      return [...document.querySelectorAll('key')].filter((k) => {
        const mods = (k.getAttribute('modifiers') || '').split(/[ ,]+/).filter(Boolean).sort().join('+');
        return mods === 'alt+shift' && (k.getAttribute('key') || '').toUpperCase() === 'N' && !k.closest('[id^="ext-keyset-id"]');
      }).map((k) => k.id);`);
    assert.deepEqual(taken, []);
  });

  it('Alt+Shift+N opens the manager, and a second press does not open another', async () => {
    assert.equal(await managers(), 0);
    const press = async () => {
      await driver.setContext(firefox.Context.CHROME);
      try {
        await driver.actions().keyDown(Key.ALT).keyDown(Key.SHIFT).sendKeys('n').keyUp(Key.SHIFT).keyUp(Key.ALT).perform();
      } finally {
        await driver.setContext(firefox.Context.CONTENT);
      }
    };
    await press();
    await waitFor(async () => (await managers()) === 1, 'the manager to open');
    await press();
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(await managers(), 1);
  });
});
