#!/usr/bin/env node
'use strict';
/*
 * Checks that this machine can build and test Tab Nap, and says plainly what is
 * missing. Run it with `npm run doctor`. `npm run test:e2e` runs it first, so a
 * missing browser is reported in one clear line instead of as seven cancelled tests.
 *
 * Nothing is hard-coded that the project already knows: the Firefox minimum comes
 * from the manifest, and the Node requirement from the installed dev dependencies.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

/* ------------------------------ pure helpers ------------------------------ */

function parseVersion(text) {
  const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(text));
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}

function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

/**
 * Does `version` satisfy a Node "engines" range? Understands the forms the
 * dependencies use: ">=22.0.0", "^22.23.4" and alternatives joined by "||".
 * A form it does not understand is treated as satisfied, so it never blocks wrongly.
 */
function satisfies(version, range) {
  const v = parseVersion(version);
  return String(range).split('||').some((part) => {
    const m = /^\s*(\^|>=)?\s*v?(\d+(?:\.\d+){0,2})\s*$/.exec(part);
    if (!m || !v) return true;
    const target = parseVersion(m[2]);
    if (m[1] === '>=') return compare(v, target) >= 0;
    if (m[1] === '^') return v[0] === target[0] && compare(v, target) >= 0;
    return compare(v, target) === 0;
  });
}

/** The major version from `firefox --version` output such as "Mozilla Firefox 162.0". */
function firefoxMajor(output) {
  const m = /Firefox\s+(\d+)\./i.exec(String(output));
  return m ? Number(m[1]) : null;
}

/* -------------------------------- checks ---------------------------------- */

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000 });
  return r.error || r.status !== 0 ? null : (r.stdout + r.stderr).trim();
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}

const result = (level, text, fix) => ({ level, text, fix });

function checkNode(root) {
  const pkg = readJson(path.join(root, 'package.json')) || {};
  const unmet = [];
  for (const name of Object.keys(pkg.devDependencies || {})) {
    const installed = readJson(path.join(root, 'node_modules', name, 'package.json'));
    const range = installed && installed.engines && installed.engines.node;
    if (range && !satisfies(process.versions.node, range)) unmet.push(`${name} needs Node ${range}`);
  }
  if (unmet.length) {
    return result('fail', `Node ${process.versions.node} is too old for: ${unmet.join('; ')}`,
      'Install a current Node 22 or 24 (for example with nvm: `nvm install 24`).');
  }
  return result('ok', `Node ${process.versions.node}`);
}

function checkDependencies(root) {
  const pkg = readJson(path.join(root, 'package.json')) || {};
  const missing = Object.keys(pkg.devDependencies || {})
    .filter((n) => !fs.existsSync(path.join(root, 'node_modules', n, 'package.json')));
  return missing.length
    ? result('fail', `dependencies not installed (${missing.join(', ')})`, 'Run `npm ci`.')
    : result('ok', 'npm dependencies installed');
}

function candidateBinaries(env, platform) {
  if (env.FIREFOX_BIN) return { list: [env.FIREFOX_BIN], explicit: true };
  const list = ['firefox'];
  if (platform === 'darwin') list.push('/Applications/Firefox.app/Contents/MacOS/firefox');
  if (platform === 'win32') list.push('C:\\Program Files\\Mozilla Firefox\\firefox.exe');
  return { list, explicit: false };
}

function checkFirefox(root, env, needed) {
  const manifest = readJson(path.join(root, 'extension', 'manifest.json')) || {};
  const min = parseInt((((manifest.browser_specific_settings || {}).gecko || {}).strict_min_version || '0'), 10);
  const { list, explicit } = candidateBinaries(env, process.platform);
  const level = needed ? 'fail' : 'warn';
  const fix = 'Install Firefox ' + min + ' or newer, or point FIREFOX_BIN at it. Without root access: ' +
    'micromamba create -p ~/ffenv -c conda-forge firefox geckodriver (see AGENTS.md). ' +
    'Note: Chromium and Chrome cannot run this extension.';
  for (const bin of list) {
    const out = run(bin, ['--version']);
    if (!out) continue;
    const major = firefoxMajor(out);
    if (major === null) return result('warn', `${bin} runs but is not recognisably Firefox: "${out.slice(0, 60)}"`, fix);
    if (major < min) return result(level, `Firefox ${major} found, but the extension needs ${min} or newer`, fix);
    return result('ok', `Firefox ${major} (${bin}), the extension needs ${min}+`);
  }
  if (explicit) return result(level, `FIREFOX_BIN is set to "${env.FIREFOX_BIN}", which does not run as Firefox`, fix);
  return result(level, 'Firefox not found' + (needed ? '' : ' (only needed for npm run test:e2e)'), fix);
}

function checkGeckodriver(env) {
  if (env.GECKODRIVER) {
    return fs.existsSync(env.GECKODRIVER)
      ? result('ok', `geckodriver (${env.GECKODRIVER})`)
      : result('fail', `GECKODRIVER is set to "${env.GECKODRIVER}", which does not exist`, 'Fix or unset GECKODRIVER.');
  }
  const out = run('geckodriver', ['--version']);
  if (out) return result('ok', `geckodriver on the PATH (${out.split('\n')[0]})`);
  return result('ok', 'geckodriver not installed: Selenium will download it, which needs internet access (or set GECKODRIVER)');
}

function checkGit() {
  const name = run('git', ['config', 'user.name']);
  const email = run('git', ['config', 'user.email']);
  if (!name || !email) {
    return result('warn', 'git author name or email is not set', 'Use the maintainer\'s identity: `git log --format=\'%an <%ae>\' | grep -v \'\\[bot\\]\' | head -1`.');
  }
  if (/example\.(invalid|com)$/i.test(email)) return result('warn', `git email looks like a placeholder (${email})`, 'Use the maintainer\'s real address.');
  return result('ok', `git identity ${name} <${email}>`);
}

function checkPython() {
  const ok = run('python3', ['-c', 'import lz4']);
  return result('ok', ok !== null ? 'python3 with lz4 (only needed to regenerate test fixtures)' : 'python3 lz4 not available (optional: only to regenerate test fixtures with `pip install lz4`)');
}

function runChecks({ root = ROOT, env = process.env, e2e = false } = {}) {
  return [
    checkNode(root),
    checkDependencies(root),
    checkFirefox(root, env, e2e),
    checkGeckodriver(env),
    checkGit(),
    checkPython()
  ];
}

/* --------------------------------- main ----------------------------------- */

function main() {
  const e2e = process.argv.includes('--e2e');
  const results = runChecks({ e2e });
  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' };
  for (const r of results) {
    console.log(`${mark[r.level]}  ${r.text}`);
    if (r.level !== 'ok' && r.fix) console.log(`      -> ${r.fix}`);
  }
  const failed = results.filter((r) => r.level === 'fail').length;
  console.log(failed ? `\n${failed} problem(s) to fix first.` : '\nReady.');
  process.exit(failed ? 1 : 0);
}

module.exports = { satisfies, firefoxMajor, parseVersion, runChecks };

if (require.main === module) main();
