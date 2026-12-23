# Large sessions, measured

Measured on 23 December 2026 with Firefox 162, headless, on a modest Linux container (one CPU core). A faster computer will be quicker; the shape of the curve is what matters. Repeat with `npm run test:scale`, or give your own sizes as tabs/windows: `SCALE=10000/20 npm run test:scale`.

## Restore time

Repeat runs on the same machine differed a great deal, at times by more than double: 1,000 tabs took between 26 s and 57 s, and 3,000 over six windows between 42 s and 76 s. The table shows the first run of each, which was the quickest.

| Tabs | Windows | Time |
|---|---|---|
| 200 | 1 | 2.1 s |
| 1,000 | 1 | 25.5 s |
| 2,000 | 1 | 109 s |
| 3,000 | 1 | 278 s |
| 3,000 | 6 | 42 s |
| 10,000 | 20 | 138 s |

Exactly one tab per window loaded in every case, and the manager page never went more than 80 ms without running.

**Firefox adds a tab more slowly the more tabs its window already has**, so the time grows with the square of the window size. This is Firefox's own cost: `tabs.create` called in a loop by a throwaway extension, with no WebDriver attached, slowed down the same way (1,000 tabs took about 31 s), and a headed Firefox on a virtual display behaved the same at 600 tabs. Sending the calls in batches of 100 saved only about a fifth at 600 tabs. Several smaller windows are far quicker than one large one.

What Tab Nap does about it: from 1,000 tabs in one window it says beforehand that the restore takes a while. The progress bar keeps counting, and **Stop** followed by **Restore the rest** works at any point.

**10,000 tabs in one window has not been run.** Following the curve it would take most of an hour on the test machine.

## Other sizes

| What | Measured |
|---|---|
| Manager: load a 10,000-tab file, tick it, open its tab list, search it | longest freeze 170 ms (opening the list) |
| Restore message to the background page | about 140 bytes per tab: 1.4 MB for 10,000 tabs |
| One snapshot | about 140 bytes per tab with the tests' short addresses: 1.4 MB for 10,000 tabs; longer addresses take more |
| One write to `storage.local` | 64 MB in 3 s, 200 MB in 13 s, 300 MB in 20 s, all succeeded |

No limit on list or message size was found at these sizes.

**Snapshots of very large sessions.** All snapshots are stored together and rewritten on each save, so with thousands of tabs open the kept history can reach tens of megabytes or more, and each save takes correspondingly longer. The largest write tried was 300 MB; where the real limit lies is not known. If a save fails, the *Saved snapshots* panel says so and offers to try again; a longer interval between snapshots means fewer writes.
