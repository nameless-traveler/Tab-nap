'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { satisfies, firefoxMajor } = require('../scripts/doctor.js');

const DOCTOR = path.join(__dirname, '..', 'scripts', 'doctor.js');
const MIN_FIREFOX = parseInt(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', 'manifest.json'), 'utf8'))
  .browser_specific_settings.gecko.strict_min_version, 10);

const doctor = (args, env) => spawnSync(process.execPath, [DOCTOR, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

/** A stand-in "firefox" that only knows how to print its version (not on Windows). */
function fakeFirefox(version) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-ff-')), 'firefox');
  fs.writeFileSync(file, `#!/bin/sh\necho "Mozilla Firefox ${version}"\n`, { mode: 0o755 });
  return file;
}

test('satisfies understands the Node ranges the dependencies use', () => {
  const range = '^22.23.4 || ^24.22.1 || >= 26.12.1';
  assert.ok(satisfies('22.23.5', range));
  assert.ok(satisfies('22.23.4', range));
  assert.ok(!satisfies('22.22.0', range));
  assert.ok(satisfies('24.24.0', range));
  assert.ok(!satisfies('24.15.0', range));
  assert.ok(!satisfies('25.1.0', range), 'a major version no alternative covers');
  assert.ok(satisfies('26.12.1', range));
  assert.ok(satisfies('27.0.0', range));
  assert.ok(satisfies('20.0.0', '>=20.0.0'));
  assert.ok(!satisfies('19.9.0', '>=20.0.0'));
  assert.ok(satisfies('22.0.0', 'some form we do not know'), 'never blocks on a range it cannot read');
});

test('firefoxMajor reads the version a browser prints', () => {
  assert.equal(firefoxMajor('Mozilla Firefox 162.0'), 162);
  assert.equal(firefoxMajor('Mozilla Firefox 140.5.0esr'), 140);
  assert.equal(firefoxMajor('Chromium 120.0.6099.0'), null);
  assert.equal(firefoxMajor(''), null);
});

test('doctor passes on a working checkout without needing a browser', () => {
  const r = doctor([], { FIREFOX_BIN: '' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Node \d+/);
  assert.match(r.stdout, /npm dependencies installed/);
});

test('with --e2e a missing Firefox is one clear message that also says Chromium cannot be used', () => {
  const r = doctor(['--e2e'], { FIREFOX_BIN: path.join(os.tmpdir(), 'no-such-firefox') });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAIL\s+FIREFOX_BIN is set to .*does not run as Firefox/);
  assert.match(r.stdout, /Chromium and Chrome cannot run this extension/);
});

test('with --e2e a Firefox older than the manifest minimum is rejected, and a newer one accepted', { skip: process.platform === 'win32' }, () => {
  const old = doctor(['--e2e'], { FIREFOX_BIN: fakeFirefox(MIN_FIREFOX - 1 + '.0') });
  assert.equal(old.status, 1);
  assert.match(old.stdout, new RegExp(`Firefox ${MIN_FIREFOX - 1} found, but the extension needs ${MIN_FIREFOX} or newer`));

  const fine = doctor(['--e2e'], { FIREFOX_BIN: fakeFirefox(MIN_FIREFOX + 20 + '.0') });
  assert.equal(fine.status, 0, fine.stdout);
  assert.match(fine.stdout, new RegExp(`Firefox ${MIN_FIREFOX + 20}`));
});

test('without --e2e a missing Firefox is only a warning', () => {
  const r = doctor([], { FIREFOX_BIN: path.join(os.tmpdir(), 'no-such-firefox') });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /warn\s+FIREFOX_BIN is set to/);
});
