# Instructions for coding agents and new contributors

Tab Nap is a Firefox extension that restores windows and tabs selectively and lazily (one tab loads, the rest wait) and keeps its own snapshots of windows Firefox has forgotten. Read these first, in this order:

1. [docs/ROADMAP.md](docs/ROADMAP.md) for what to build and why, and what is deliberately not planned
2. [docs/TASKS.md](docs/TASKS.md) for the work list (pick by priority and dependencies)
3. [docs/FIREFOX-BEHAVIOUR.md](docs/FIREFOX-BEHAVIOUR.md) for what Firefox does on its own, measured

## How the maintainer works

- **You do not push.** Produce patches with `git format-patch`, numbered after the last one, one logical change per commit. The maintainer names the next patch number in the prompt. The maintainer applies them with `git am` on a branch, opens a pull request for each, and merges them in order.
- **The maintainer is the author of every commit.** Use the identity already in the history, skipping bot commits (`git log --format='%an <%ae>' | grep -v '\[bot\]' | head -1`): set it with `git config user.name` and `user.email` in each clone, and pass it with `--author` on every commit. Never invent an identity or leave a placeholder email.
- **Give a branch name and the commands with each patch.** Name a task's branch like `t-13-restore-the-rest`, anything else like `fix/pinned-order` or `docs/branch-names`. The patches are saved in `~/Downloads`, so write the commands like this, one block per patch, and say which earlier patch must be merged first:

  ```bash
  git switch main && git pull
  git switch -c <branch>
  git am ~/Downloads/<patch file>
  git push -u origin <branch>
  ```
- **Credit AI help with a trailer and no model name or version:** `Co-authored-by: Claude <noreply@anthropic.com>` (use the tool's own name if it is not Claude).
- **Commit style:** Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `ci:`, `chore:`). The body explains why, not only what. Every commit must pass the checks on its own.
- **Fetch `origin/main` right before you export.** Dependabot merges change `package.json` and `package-lock.json`, and a patch built on an older base fails to apply (this happened once). If the lockfile conflicts, keep main's version and run `npm install --package-lock-only`.
- **Prove the patch applies:** clone `main` fresh, run `git am` on it, then run every check below from a clean `npm ci`. If a patch needs one that is not merged yet, start its branch from the earlier one, number them in that order, and prove that they apply together, in that order.
- **Give a pull request description with each patch:** what and why, what changed, how you tested it, and what you could not verify. Name any earlier patch it depends on.

## Checks (all must pass, on a fresh clone)

Run `npm run doctor` first: it checks Node, the installed dependencies, Firefox, geckodriver and the git identity, and says exactly what is missing. `npm run test:e2e` runs it automatically.

```bash
npm ci
npm test          # unit and jsdom UI tests, against a simulated Firefox
npm run lint      # web-ext lint: 0 errors and 0 warnings
npm run test:e2e  # the real extension in a real headless Firefox 142+
npm run test:scale # 1,000 and 3,000 tab restores in a real Firefox (one to three minutes here)
npm run build     # produces web-ext-artifacts/tab_nap-<version>.zip
# Signing is the maintainer's (docs/RELEASING.md): never ask for the API keys.
```

Needs a current Node 22 or 24 (at the time of writing `selenium-webdriver` requires 22.23.4+ or 24.22.1+; check the `engines` of the dev dependencies if installs complain). For workflow files also run `actionlint`. Read the test output itself before committing: a pipe such as `node --test | grep` reports `grep`'s exit status, and a missing `node_modules` shows up as one failing file, not as an error.

### A real Firefox without root access

```bash
curl -L https://github.com/mamba-org/micromamba-releases/releases/latest/download/micromamba-linux-64 -o micromamba && chmod +x micromamba
./micromamba create -y -p ~/ffenv -c conda-forge firefox geckodriver
FIREFOX_BIN=~/ffenv/bin/firefox GECKODRIVER=~/ffenv/bin/geckodriver npm run test:e2e
```

On a normal machine, install Firefox 142 or newer and run `npm run test:e2e` directly. geckodriver is optional: without it, Selenium downloads one, which needs internet access.

**Chromium and Chrome are not used and cannot run this extension.** It is Firefox-only (Firefox manifest keys, the `browser.*` API, and Firefox behaviour such as creating tabs that are already discarded), so the real-browser tests drive Firefox through geckodriver. Packages of Firefox that run inside a sandbox, such as the Ubuntu Snap, have been reported to cause trouble with geckodriver; if the browser will not start, use a tarball from Mozilla or the micromamba route above.

## Where things are

| Path | What it does |
|---|---|
| `extension/background.js` | restore engine, snapshots, closed-window archive, and the message API |
| `extension/lib/lsr.js` | file parsers, exporters, search filter, snapshot pruning, stored-data versions, address rules (also loaded by the tests) |
| `extension/manager/` | the page that opens from the toolbar button |
| `tests/*.test.js` | unit and UI tests; `tests/helpers/fake-firefox.js` is the simulated browser |
| `tests/e2e/` | real-Firefox tests |
| `tests/fixtures/` | synthetic sessions; `make_fixtures.py` regenerates them |

Messages between the manager and the background page: `lsr-restore`, `lsr-resume`, `lsr-recover`, `lsr-cancel`, `lsr-status`, `lsr-progress` (background to page), `lsr-snap-list`, `lsr-snap-get`, `lsr-snap-delete`, `lsr-snap-clear`, `lsr-snap-now`, `lsr-settings-set`, `lsr-snap-pause` and `lsr-notice-answer`. Stored data lives under `lsr_snapshots` and `lsr_settings`. Both carry a `schema` number; before changing what is stored, read the rules and the steps for adding version 2 in `extension/lib/lsr.js` ("Stored data: versions").

## Rules learned the hard way

1. **A real Firefox is the source of truth.** The simulated one hid a missing manifest permission and a pinned-tab rule, and the snapshot feature shipped broken as a result. When code depends on how a browser API behaves, check it in real Firefox first, then teach `fake-firefox.js` the same rule (it already enforces manifest permissions and refuses a pinned and discarded tab).
2. **A scripted edit that matches nothing is not an error.** A `str.replace` that found nothing left the manifest without three permissions. After any scripted change, check that it happened (`git diff`, `grep`, or an assertion).
3. **Declare every permission you use, and document it.** `tests/manifest.test.js` fails if the code calls a gated API the manifest does not declare, if a permission is declared but unused, or if the README does not mention it. A new permission needs a stated reason.
4. **Never put text from tabs or files into `innerHTML`.** Titles and addresses are untrusted. The code uses `textContent` everywhere; keep it that way.
5. **Do not break stored data or file compatibility.** The add-on id (storage is keyed to it), the `lsr_*` storage keys, the `lazy-session-restore` format tag written into exports and the `lsr-*` message names are compatibility surface. The id is final (`tab-nap@nameless-traveler`); changing it would orphan every user's snapshots.
6. **No network requests, no analytics, no runtime dependencies.** The extension has none, and that is a promise made to users in the README.
7. **Never commit a real session file or anything from one.** They contain cookies and browsing history. Fixtures are synthetic. Before you send a patch, search it for addresses and titles from any real file you were given.
8. **Claim only what has been measured.** The README comparison with Firefox is backed by `docs/FIREFOX-BEHAVIOUR.md`. Do not say Firefox cannot restore tabs lazily (it can, for a closed window), and do not quote memory figures until T-25 has measured them properly.
9. **Stay inside the roadmap.** If an idea is on the "not planned" list, or is not on the roadmap at all, ask first.

## Facts that cost time to find

- `tabs.create` gets slower as its window fills (measured in `docs/LARGE-SESSIONS.md`), so one window of thousands of tabs takes minutes. It is Firefox's cost, not the extension's.
- Firefox keeps pinned tabs over a normal quit even with session restore off, so a test that needs a real loss has to close them.
- `sessions.getRecentlyClosed` reports `pinned: false` and `active: false` for every tab of a closed window (Firefox 153.9 ESR and 162). Only snapshots know either.
- An MV2 toolbar button starts inside the Extensions menu unless the manifest says `default_area: "navbar"`, which applies to new installs only. In the menu its badge is not visible.
- `tabs.create({ pinned: true, discarded: true })` fails ("Pinned tabs cannot be created and discarded"). Create the tab discarded, then pin it.
- Extensions cannot open `about:`, `file:`, `data:` or `javascript:` addresses with `tabs.create`. The restore skips them and lists why.
- Opening a tab in a container needs the `cookies` permission (kept optional). `contextualIdentities` cannot be an optional permission, so the code does not look containers up: a container id that no longer exists is expected to be refused by Firefox, and the restore then falls back to the default container. That fallback has only been tested against the simulation, not in a real Firefox; add a real check if you touch it.
- The manifest's `data_collection_permissions` key needs Firefox 140 (desktop) or 142 (Android), and `web-ext lint` applies one minimum to both, which is why the minimum is 142 (see T-26).
- `.github/dependabot.yml`: the `semver-*-days` cooldown options are rejected for the `github-actions` ecosystem. The public JSON schema does not catch this; only GitHub does.
- The real-Firefox helpers in `tests/e2e/helpers.js` can seed and read the real extension's storage, restart its background script, break its storage writes and read the toolbar button's tooltip. The comment at the top of that file lists them and what Firefox does. The tests share one Firefox, so reset what a test changes, and remember that the snapshot timer first fires a minute after the extension starts.
- In the real-Firefox tests, WebDriver cannot navigate to a `moz-extension:` address, so the manager page is opened from Firefox's privileged context, which needs the environment variable `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` (the helpers set it). Close windows from the privileged side (`win.close()`) so Firefox records them as closed. Give every session file a unique name, because the tests wait for the manager to mention it. Read text inside a collapsed `<details>` with `textContent`, since `getText()` skips it.

## Decisions that belong to the maintainer

Do not decide these. Ask, and record the answer in `docs/TASKS.md`.

- Settled already: the add-on id is `tab-nap@nameless-traveler`, the copyright holder in `LICENSE` is `nameless-traveler`, and snapshots stay on by default, with a first-run notice (T-04).
- The minimum Firefox version (T-26)
- Anything that needs credentials, such as signing on addons.mozilla.org. Never ask for a token in chat.

## Definition of done

- Every check above passes on a fresh clone with the patches applied
- The README and the changelog say what changed, if a user could notice it
- The task's status in `docs/TASKS.md` is updated
- A change that touches a browser API has been run in a real Firefox, not only in the simulation
- Each new test has been seen to fail: undo the fix or the feature for a moment, watch the test go red, then restore the file and check it with `git diff`. A test that passes the first time may check nothing.
