# Changelog

## 2.0.0

- **A redesigned manager page:** a compact header in place of the dark banner, one style for every box, button and field, a *Snapshots* section of its own, the newest Recover entry picked out with the only filled button, and colours that follow Firefox’s light and dark themes. Long titles and addresses stay inside their boxes, and tab titles are no longer hidden behind their addresses. Nothing about how restoring or saving works has changed.

- **More control over what is saved:** a list of addresses that are never saved, a pause for an hour or until Firefox restarts, a note beside the export buttons saying what the file contains, and a *Delete all* that says what it erases and keeps.
- **Fixed: deleted closed windows came back.** After *Delete all*, or deleting one closed window, the next window you closed copied it from Firefox's recently closed list again. Windows closed while snapshots were off are no longer copied later either.
- **The add-on id is now `tab-nap@nameless-traveler`.** Firefox treats this as a different add-on from earlier builds: **snapshots saved under the old id are not carried over**. To keep one, before changing over, open it in the old build under *Saved snapshots*, tick its windows and save them with *JSON*. Then remove the old build, so that the two do not run side by side. Exported files from earlier builds still load.
- **Tab Nap now says that it saves your tabs.** The first time the manager opens, a notice explains what is saved, where, and for how long, with *Keep snapshots* and *Turn off*. On a new install, *Turn off* also deletes what was saved before you chose. If you already used Tab Nap, your history stays. The notice ends with how to find the button again.
- **Alt+Shift+N opens Tab Nap**, and new installs put its button on the toolbar instead of inside the Extensions menu. Existing installs keep the button where it is.
- **The toolbar button tells you when a restart lost tabs**, with a badge and a tooltip giving the size of your last session. The badge shows only while the button is on the toolbar.
- **New: Recover.** The manager now opens on a list of what you have lost (closed windows, closed tabs and snapshots, with anything already open left out), newest first, each with one *Restore* button. A lost window is back in two clicks from the toolbar. The session-file and snapshot tools are below it.
- **Skipped tabs now show which reason applies to which address**, and the reasons are more accurate: a broken web address is called *not a valid address*, a host and port without `http://` is no longer mistaken for a scheme, and Tab Nap no longer says Firefox refuses an address when it is Tab Nap that does not restore it.
- **Fixed: controls showed when they had nothing to do:** an idle progress bar with *Stop*, *Select matching* and *Unselect matching* without a search, and the container option and *Last used* filter for files that cannot use them.
- **Fixed: pinned tabs could come back in the wrong order** when the tab chosen to load was a pinned one other than the first.
- **Large sessions have been measured**, up to 10,000 tabs over 20 windows, with one tab loading in each. Firefox gets slower at adding tabs as a single window fills, so from 1,000 tabs in one window the manager now says before you start that it will take a while. See `docs/LARGE-SESSIONS.md`.
- **A stopped restore can be finished.** After *Stop*, the result offers *Restore the rest*, which opens only the tabs that were not opened yet and fills the half-done window first.
- **You can now see that the safety net works.** Above the *Saved snapshots* panel, Tab Nap shows when the last snapshot was taken, how many windows and tabs it holds, and whether your open windows have changed since. The toolbar button's tooltip shows the same.
- **A failed snapshot is no longer silent.** If Tab Nap cannot save a snapshot or archive a closed window (a full disk, say), it says so in plain words, with Firefox's own message and a *Try again* button, instead of only writing to the console. It also warns when snapshots are switched off, or when none has been saved or checked for more than a day.
- **Stored snapshots and settings now carry a format version**, so a later release can change how they are kept without losing anything. A version of Tab Nap that finds data it cannot read (written by a newer release, or damaged) leaves it exactly as it is and shows how many entries that is in the *Saved snapshots* panel. If it does not recognise the stored data at all, snapshots pause with a message instead of overwriting it. *Delete all* still erases everything, and now says how many unreadable entries it will take with it.
- **Fixed: pruning could delete snapshot records it did not understand, and an unexpected value in storage was treated as an empty list**, which the next save would then overwrite.

## 1.1.1

- **Fixed: snapshots did not work in 1.1.0.** The manifest left out the `storage`, `unlimitedStorage` and `alarms` permissions, so the background script stopped at startup: the *Saved snapshots* panel stayed empty and no snapshot or closed-window archive was ever taken. Everything else (restoring, searching, containers) was unaffected.
- **Fixed: pinned tabs that were not the one loading were skipped.** Firefox refuses to create a tab that is both pinned and waiting, so such tabs are now created waiting and pinned afterwards.
- A restore that opens nothing (every selected tab already open, for example) now says so and shows the reasons straight away, instead of "Opened 0 tabs".
- Requires Firefox 142 or newer (was 120). Mozilla requires the manifest's data-collection declaration for new add-on submissions, and that key is only valid from Firefox 140 on desktop and 142 on Android.
- New end-to-end tests run the extension in a real Firefox (`npm run test:e2e`, and in CI). A manifest test now checks that the permissions match what the code uses.

## 1.1.0

- **Renamed from Lazy Session Restore to Tab Nap.** The add-on id, saved-file format and stored snapshots are unchanged, so older backups and snapshots keep working.
- **Pick individual tabs.** Every tab has its own checkbox. A search box finds tabs by title or address across all windows, and *Select matching* / *Unselect matching* act on what you see.
- **Filter by last used** (past day, week, month, 3 months, older), using the times Firefox records.
- **Skip tabs that are already open or repeated**, on by default.
- **Container tabs** can be restored into their original containers (asks for the optional `cookies` permission only when you tick the option).
- **Recently closed tabs** from session files, the Scrounger and the live session can be listed and restored.
- **Automatic snapshots**: a rolling record of open windows and a copy of every closed window, kept inside the extension. A *Saved snapshots* panel opens, deletes and configures them. On by default; private windows are never saved.
- Requires Firefox 120 or newer.
- New permissions: `storage`, `unlimitedStorage`, `alarms`. Optional: `cookies`.

## 1.0.0

- First release: restore windows lazily from Firefox session files (`.jsonlz4`), session JSON, Session History Scrounger HTML, this extension's own JSON/HTML, or a list of links. One tab per window loads, the rest wait.
