/*
 * Check that a signed .xpi holds exactly the extension's files of the current commit, so that what
 * is released is what was tested. Signing adds META-INF/; nothing else may differ.
 *
 *   npm run verify-signed -- web-ext-artifacts/<name>.xpi
 */
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

/** The files in a zip archive, by name. Enough of the format for the packages web-ext makes. */
function unzip(zip) {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('This file is not a zip archive.');
  const out = new Map();
  let at = zip.readUInt32LE(end + 16); // the central directory
  for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (name.endsWith('/')) continue;
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error(`${name}: unsupported compression in this zip archive.`);
    out.set(name, method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data));
  }
  return out;
}

function same(name, a, b) {
  if (a.equals(b)) return true;
  // The signing service may rewrite the manifest's layout; its contents must be unchanged.
  if (name !== 'manifest.json') return false;
  return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
}

/** What differs between the package and the files expected in it: a list of lines, empty if nothing. */
function differences(zip, expected) {
  const packed = unzip(zip);
  const out = [];
  for (const [name, content] of packed) {
    if (expected.has(name) && !same(name, content, expected.get(name))) out.push('differs: ' + name);
  }
  for (const name of expected.keys()) if (!packed.has(name)) out.push('missing from the package: ' + name);
  for (const name of packed.keys()) if (!expected.has(name) && !name.startsWith('META-INF/')) out.push('not in the commit: ' + name);
  return out;
}

/** The files under extension/ as the current commit has them. */
function committed(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const names = git('ls-tree', '-r', '-z', '--name-only', 'HEAD', 'extension').toString('utf8').split('\0').filter(Boolean);
  return new Map(names.filter((n) => !path.basename(n).startsWith('.'))
    .map((n) => [n.slice('extension/'.length), git('show', `HEAD:${n}`)]));
}

module.exports = { differences };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error('Usage: npm run verify-signed -- <the signed .xpi>');
    process.exit(2);
  }
  const root = path.join(__dirname, '..');
  const found = differences(fs.readFileSync(file), committed(root));
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root }).toString().trim();
  if (found.length) {
    console.error(`${file} is NOT the build of commit ${commit}:\n  ${found.join('\n  ')}`);
    process.exit(1);
  }
  const signed = [...unzip(fs.readFileSync(file)).keys()].some((n) => n.startsWith('META-INF/'));
  console.log(`${file} holds exactly the extension files of commit ${commit}${signed ? ', plus the signature' : ' (it is NOT signed)'}.`);
}
