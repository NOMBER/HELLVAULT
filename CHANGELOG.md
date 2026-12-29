# Changelog

## Unreleased: Stage IV-A.7 Release Candidate (SDK 0.2.4, visual export folder picker, resume run time)

- **OBSIGAMA SDK 0.2.4:** vendored byte-identically from ObsiGama #1 (`SHA256SUMS`); supports per-account achievement unlocks on shared devices.
- **Kill Log export folder picker:** added "Browse…" (uses desktop system folder dialog when supported, keeping the in-vault write boundary) and built-in "Vault folders" picker (`FuzzySuggestModal`), alongside manual path input and "Default".
- **Run accounting:** fixed `Game.resume()` (resuming a saved run via Escape after restart) to re-attach the active run id so play time is attributed to the finished session; omitted zero `playtime_ms` stat deltas.

## Unreleased: Kill Log export dialog, run accounting checks (draft, Stage IV-A.6)

- **Export dialog** (Kill Log → "Export…"): CSV or JSON; the whole history (default) or only the current search
  results; folder: by default `<plugin folder>/exports` (inside `.obsidian`), or any folder inside the vault; the
  choice is saved and can be reset to the default. The dialog shows the file path before writing.
- Exports never overwrite: every export gets a time-stamped name, a second one in the same second gets " (2)". Before
  this, a second export on the same day replaced the first one (reproduced).
- CSV cells that start with `=`, `+`, `-`, `@`, tab or CR get a leading apostrophe so a spreadsheet does not run them as
  formulas (before: a note named `=HYPERLINK(...)` was written as a live formula).
- The success notice appears only after the file was written and read back, with the exact path, the count and the
  buttons "Open folder" / "Copy path". Folders outside the vault, `..`, the plugin folder itself (saves, kill archive)
  and the rest of the config folder are refused. Exports are local only; nothing is sent to OBSIGAMA.
- Run accounting checked through the real game methods (arena death, story/linear respawn, wins, closing, "Start
  over"); no defect found. Semantics: `docs/RUN_ACCOUNTING.md`.

## Unreleased: OBSIGAMA SDK 0.2.3 (draft)

- Connecting HELLVAULT to an ObsiGama account no longer sends this device's totals to it. On a shared device account B
  got account A's kills, deaths, best arena wave and achievements after allowing the game (reproduced on Postgres v7).
- "Import local progress into @user" is a separate, explicit button in the settings (ObsiGama asks to confirm).
- Existing saves, achievements, history and queues are kept; nothing is assigned to an account by guessing.

## Unreleased: complete kill history and finalization fixes (draft, Stage IV-A.5)

- **Kill history without a limit.** Every kill (type, note, player, mode, run time, date) is kept in an archive in the plugin folder (`kills/`, monthly files of at most 5,000 entries, each with a `.bak` copy). The old in-save list (`killLog`, capped earlier) is moved there once on first start: copied, read back and verified before anything else; the save is not shortened.
- **Kill log screen:** "Recent" (200 at a time, up to 1,000) and "All time" with search by note, date range, mode filter and pages of 100; grouped by day (local time; entries without a date last). Export to JSON or CSV (a note in the vault root). Clearing: everything or entries older than a date; only the kill log is cleared — achievements, statistics and OBSIGAMA data stay. Renaming a note updates its entries.
- "Reset all progress" no longer clears the kill history (it has its own clear button); this is deliberate so a reset cannot silently drop the archive.
- A damaged archive file whose both copies are unreadable is marked and never overwritten; other months keep working.
- Performance (headless, in-memory disk): 100,000 kills — open 216 ms, search 17 ms, saving one new kill 9 ms; the screen renders at most 200 rows (recent) or 100 (one page).
- **C1:** if the run journal cannot be written, the frozen result is kept and only the journal write is retried; the run is never recomputed and nothing is sent before the write succeeded.
- **C2:** best values and one-time flags are reported per account: progress made under one account is no longer credited to the next account that plays on this device.

## Unreleased: HELLVAULT run sessions (draft, on top of OBSIGAMA SDK 0.2.2)

- A run now gets exactly one OBSIGAMA session when it really ends:
  - **Victory**: story win (first time) or linear path win.
  - **Defeat**: death on the endless arena.
  - **Abandoned**: the saved unfinished run is discarded with "Start over".
- The session duration is the run's active play time (no menus, pause, closed app) played under the account that finishes the run; it survives closing and reopening the game.
- Leaving a run (menu, closing the tab, closing or crashing Obsidian) does not end it: the run stays saved and can be continued. Continuing a saved run does not create a new run or session. Its time reaches the profile in the session sent when the run ends or is discarded.
- Every run gets a persistent **run id** when it starts. It is stored in the save, survives closing and continuing the game, and is never reused. Two different runs with identical time and kills are counted as two runs (the earlier value-based deduplication is removed). Saved runs from earlier versions get a run id on first start (additive save change; nothing is deleted).
- OBSIGAMA keeps a journal of runs by run id in `obsigama-runs.json` (with a `.bak` copy) in the plugin folder. When a run ends, its complete result (run id, operation id `hv:<runId>:final`, outcome, duration, account or "unassigned", time, stat deltas, scores) is written to the journal first, then handed to the SDK as one operation, and the run is marked final only after the SDK confirmed it on disk.
- **Crash recovery:** if Obsidian closes or a write fails in between, the journaled result is handed over again at the next start (or the next retry) with the same operation id and the same data. It is never recomputed from the current game state or the current account. The SDK adds it at most once and the server receives the same keys, so the run is counted exactly once. If the journal itself cannot be written, nothing is sent, the error is shown and kept, and the step is retried.
- Runs marked "uncertain" by earlier test builds (no journaled result) are never sent automatically, because it cannot be known whether their session was already accepted; their time stays in the local journal.
- **Accounts:** active time is counted separately for each account (and for "no account"). A session carries only the time played under the account that finishes the run. Time played under another account, or before the run was assigned, is never moved to another account; it is kept per account in a durable local record (`kept` in the journal, not removed when old run entries are pruned) for a future server-side time account. It is not shown as synced profile statistics. Results without an account still need "Add to @user" or the consent dialog.
- Limitation: the current SDK and server session format has no outcome field, so the profile counts victory, defeat and abandoned sessions equally as runs. Telling them apart on the server needs a small protocol and schema extension (not done here; production stays unchanged).
- Runs and play time lost earlier by SDK 0.1.x are not restored.
- Limits: the server deduplicates keys in `ingest_log`. Schema v7 deletes none, but allows pruning after 30 days and a retention job is planned, so a result repeated after that retention (only possible after local data loss) could count twice. Losing both copies of the journal and of `obsigama-sync.json` loses unsent results.

## Unreleased: OBSIGAMA SDK 0.2.2 (draft)

- Update the vendored OBSIGAMA SDK from 0.2.1 to 0.2.2, copied byte-for-byte from NOMBER/ObsiGama `packages/sdk` at commit `54517dd3fc104f0ffce0ccf0a94620ef5426919a` (branch `stage-1-reliability-security`). Not published as a stable release.
- SDK 0.2.2 fixes found in the Stage IV-A.5 audit: event keys of a repeated result no longer depend on achievements already unlocked on this device; a full-progress snapshot never includes results that belong to another account or to none yet; achievements reported by the server are applied only while that account is still signed in. Protocol, sync file and saves are unchanged.

## Unreleased: OBSIGAMA SDK 0.2.1 (draft)

- Update the vendored OBSIGAMA SDK from 0.2.0 to 0.2.1, copied byte-for-byte from NOMBER/ObsiGama `packages/sdk` at commit `aa2bad34f82f86f738bb1d7e786725f548a6f0d9` (branch `stage-1-reliability-security`). SDK 0.2.1 is not published as a stable release.
- SDK 0.2.1 adds optional reliable operations (`endRun({ opId })`): a repeated call never adds a second set of results, a failed write of `obsigama-sync.json` is reported instead of hidden, and nothing is sent before it is written. Without `opId` it behaves as 0.2.0; the game code of this update does not change.
- The sync file gets a new `ops` field; files of SDK 0.2.0 load as is. Saves are not changed.

## Unreleased: OBSIGAMA SDK 0.2.0 (draft)

- Update the vendored OBSIGAMA SDK from 0.1.0 to 0.2.0, copied from NOMBER/ObsiGama commit `71c832007151de855eb04f3a876d95d548e329fe`. SDK 0.2.0 is not published as a stable release.
- Fix: in SDK 0.1.x, runs played before the game was first connected to an OBSIGAMA account could be dropped from the queue when the first snapshot was sent, so those runs and their play time never reached the profile. SDK 0.2.0 keeps them.
- Saves, achievements, statistics and the OBSIGAMA sync file are kept when updating. Results already synced are not sent again.

### Results without an account and "Add to @user"

Results that were waiting in the queue of SDK 0.1.x have no reliable account, so after the update they are kept as **not assigned to an account**. The same applies to results played while sync was off, while signed out, or while another account was signed in.

- They are never sent automatically to the next account that signs in.
- If this game was never connected to an account before, they are offered in the OBSIGAMA consent dialog, which names the account and the number of results.
- Otherwise open **Settings → HELLVAULT** and press **Add to @user** (Russian: **«Добавить в @user»**) next to "Results not assigned to an account". Only then are they added to the account shown.
- Runs and play time lost by earlier SDK 0.1.x versions cannot be restored, because no reliable original events remain. Earlier statistics of some accounts may therefore be incomplete.

## 1.2.0

- Add three original synthesized soundtracks with independent music volume.
- Add exact numeric controls for sensitivity, sound effects, and music.
- Add a local kill feed and kill log with links to the actual notes.
- Index eligible Markdown notes, with included and excluded folder pickers and a refresh control.

## 1.1.1

- Count only active gameplay time in OBSIGAMA, excluding pauses and menus.
- Use names of open notes and preserve folder exclusions without listing vault files.
- Attest release assets and publish only the three files used by Obsidian.

## 1.1.0

- Add optional OBSIGAMA integration with local-first progress and opt-in sync.
- Import existing progress and report completed runs, achievements, and records.
- Clarify vault access and network use in the English and Russian READMEs.
- Update plugin metadata and styles for the community plugin checks.
- Add a reproducible build for the bundled game and vendored OBSIGAMA SDK.

## 1.0.0

- First public release.
