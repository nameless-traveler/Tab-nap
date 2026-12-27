'use strict';
// T-03: the signed .xpi must hold exactly the files that were tested.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { differences } = require('../scripts/verify-signed.js');

const root = path.join(__dirname, '..');
const source = path.join(root, 'extension');

/** The extension's files on disk, by their path inside the package. */
function files(dir, under = '') {
  return fs.readdirSync(path.join(dir, under), { withFileTypes: true }).reduce((all, e) => {
    if (e.name.startsWith('.')) return all;
    const name = under ? `${under}/${e.name}` : e.name;
    return e.isDirectory() ? new Map([...all, ...files(dir, name)]) : all.set(name, fs.readFileSync(path.join(dir, name)));
  }, new Map());
}

/** A package made by web-ext from a copy of the extension, after `change` has had its way. */
function packaged(t, change = () => {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-nap-xpi-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.cpSync(source, path.join(tmp, 'src'), { recursive: true });
  change(path.join(tmp, 'src'));
  execFileSync(process.execPath, [path.join(root, 'node_modules/web-ext/bin/web-ext.js'), 'build',
    '--source-dir', path.join(tmp, 'src'), '--artifacts-dir', path.join(tmp, 'out'), '--filename', 'x.xpi'], { stdio: 'ignore' });
  return fs.readFileSync(path.join(tmp, 'out', 'x.xpi'));
}

test('a package of the committed files has no differences; the signature files are expected', (t) => {
  const signed = packaged(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'META-INF'));
    fs.writeFileSync(path.join(dir, 'META-INF', 'mozilla.rsa'), 'signature');
  });
  assert.deepEqual(differences(signed, files(source)), []);
});

test('every changed, missing or extra file is named', (t) => {
  const other = packaged(t, (dir) => {
    fs.appendFileSync(path.join(dir, 'background.js'), '\n// changed');
    fs.rmSync(path.join(dir, 'lib', 'recover.js'));
    fs.writeFileSync(path.join(dir, 'extra.js'), '1');
  });
  assert.deepEqual(differences(other, files(source)),
    ['differs: background.js', 'missing from the package: lib/recover.js', 'not in the commit: extra.js']);
});

test('a manifest rewritten with the same contents is accepted, one with other contents is not', (t) => {
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8'));
  const write = (value) => (dir) => fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(value));
  assert.deepEqual(differences(packaged(t, write(manifest)), files(source)), []);
  assert.deepEqual(differences(packaged(t, write({ ...manifest, version: '9.9.9' })), files(source)), ['differs: manifest.json']);
});

test('a file that is not a package is refused', () => {
  assert.throws(() => differences(Buffer.from('not a zip file at all'), new Map()), /not a zip/);
});

test('one version number everywhere', () => {
  const version = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')).version;
  assert.equal(version('extension/manifest.json'), '2.0.0');
  assert.equal(version('package.json'), '2.0.0');
  assert.equal(version('package-lock.json'), '2.0.0');
  assert.match(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), /^## 2\.0\.0$/m);
});
