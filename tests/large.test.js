'use strict';
// T-20: the manager says beforehand that a very large window takes a while.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bootManager } = require('./helpers/page.js');

/** A manager page with a synthetic session: one window per entry of `sizes`, every window ticked. */
async function withWindows(sizes) {
  const p = bootManager();
  const session = {
    windows: sizes.map((n, w) => ({
      selected: 1,
      tabs: Array.from({ length: n }, (_, i) => ({ index: 1, entries: [{ url: `https://w${w}.example/${i}`, title: `Tab ${i}` }] }))
    }))
  };
  const ev = new p.w.Event('drop', { bubbles: true, cancelable: true });
  ev.dataTransfer = { files: [new p.w.File([JSON.stringify(session)], 'large.json')] };
  p.w.dispatchEvent(ev);
  await p.wait(300);
  p.$('#sel-all').click();
  return p;
}
const summary = (p) => p.$('#summary').textContent;
const hint = /A window of ([\d,]+) tabs takes a while/;

test('a window of 1,000 tabs or more comes with a warning that it takes a while', async () => {
  const p = await withWindows([1500, 20]);
  assert.equal(summary(p).match(hint)[1], '1,500');
  assert.match(summary(p), /Restore the rest/);
});

test('many smaller windows do not, unless they all go into this one window', async () => {
  const p = await withWindows([600, 600]);
  assert.doesNotMatch(summary(p), hint);
  p.$('input[name="target"][value="current"]').click();
  assert.equal(summary(p).match(hint)[1], '1,200');
  p.$('input[name="target"][value="window"]').click();
  assert.doesNotMatch(summary(p), hint);
});
