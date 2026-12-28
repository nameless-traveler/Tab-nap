'use strict';
/* The manager's layout in a real headless Firefox, with text that does not want to fit. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch, openManager, page, sleep } = require('./helpers.js');

describe('layout', () => {
  let driver;
  before(async () => {
    driver = await launch();
    await openManager(driver);
    const title = 'An-unbroken-title-' + 'x'.repeat(150);
    const tabs = [{ title, url: 'https://example.invalid/' + 'path'.repeat(60) }, { title: 'Short page', url: 'https://example.invalid/' + 'p'.repeat(300) }];
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tab-nap-layout-')), 'session.json');
    fs.writeFileSync(file, JSON.stringify({ windows: [{ tabs }] }));
    await page(driver).loadSession(file);
    await driver.executeScript("document.querySelector('.win details').open = true");
  });
  after(async () => { if (driver) await driver.quit(); });

  it('shows each tab’s title above its address, even with no last-used time', async () => {
    const rows = await driver.executeScript(`return [...document.querySelectorAll('.row')].map((r) => {
      const t = r.querySelector('.t').getBoundingClientRect(), u = r.querySelector('.u').getBoundingClientRect();
      return { titleWidth: t.width, above: t.bottom <= u.top + 1 };
    });`);
    assert.equal(rows.length, 2);
    for (const row of rows) assert.ok(row.titleWidth > 50 && row.above, JSON.stringify(row));
  });

  for (const width of [1200, 520]) {
    it(`never scrolls sideways at ${width}px`, async () => {
      await driver.manage().window().setRect({ width, height: 800 });
      await sleep(500);
      const [content, view] = await driver.executeScript(`
        document.body.style.overflowX = 'visible'; // measure what the clipping would hide
        const size = [document.documentElement.scrollWidth, document.documentElement.clientWidth];
        document.body.style.overflowX = '';
        return size;`);
      assert.ok(content <= view + 1, `${content}px of content in ${view}px`);
    });
  }
});
