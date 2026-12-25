# Studies

The Studies app shows this repository's four studies inside [Pi Roam](https://pi.dev): where session time goes, call
speed, prompt-cache retention and compaction. Pick a study and a window (7 days, 28 days, 3 months), read the page,
refresh it, or keep it as a report.

```
 app (app.tsx, keep.tsx)  ──►  Studies, owners only (server.ts)  ──►  Runner (runner.ts)  ──►  run.mjs ──► bin/trace-analytics.mjs
        ▲                            │ frame: one-time address            results on disk, one run        a process per run
        └── sandboxed page ◄─────────┘ keep: an HTML widget
```

The plugin holds no formula, no log parser and no chart of its own. It runs the same command as a terminal does and
shows the `report.html` that the command writes. A new study needs a name in `contract.ts` and its words in
`messages.ts`.

## What must stay true

| Property | Why | Check |
|---|---|---|
| Only owners of the Pi see or start a study, whatever roles others have. | A study reads every log of the machine, across all places. | `test/server.test.ts` |
| A run cannot slow or break the server: a process of its own, one at a time, at low priority, stopped after 10 minutes, ended with the server. | Pi Roam's sessions matter more than a chart. | `test/runner.test.ts` |
| A result appears whole or not at all, and a failed run keeps the last good one. | A half-written page looks like a finding. | `test/runner.test.ts` |
| Opening the app never repeats finished work. Only a pick without a result starts a run, once. | Looking is free. | `test/app.test.ts` |
| The page can reach nothing: no network, no Pi, no storage. | It shows text from logs. | `test/server.test.ts` |
| A kept report is exactly the page shown, and never changes afterwards. | It is evidence with a date. | `test/server.test.ts` |
| The Keep dialog says who will see the report and what it holds. | A place can be shared. | `test/app.test.ts` (screenshot) |

Results live in the Pi's data folder under `server/hc.studies/`, the newest per study and window. Deleting the folder
while the server is stopped only means that studies run again.

## Install

Pi Roam 1.11 or newer. The repository is the plugin source: the root `package.json` points Pi Roam to this folder.

```sh
pi-roam plugin install <this repository or a checkout of it>
```

Open it with ⌘K, "Open Studies", or with its button at the top of the Coding app's rail.

## Develop

```sh
npm install --ignore-scripts      # in this folder
npm run check
npm test
```

The browser test runs with `PI_ROAM_BROWSER_TESTS=1` and `CHROMIUM_BIN=<a Chromium>`; `PI_ROAM_SHOTS=<folder>/` keeps its
screenshots. All tests use invented logs (`test/logs.ts`) and a Pi of their own.
