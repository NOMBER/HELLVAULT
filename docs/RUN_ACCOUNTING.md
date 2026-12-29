# HELLVAULT run accounting (OBSIGAMA sessions)

What counts as one run in the ObsiGama profile, and which game events produce it. Checked through the real game
methods in `tests/run-chain.test.js` (headless: real `Game` logic, drawing stubbed; not a test in real Obsidian).

| Game event | Profile | Notes |
|---|---|---|
| Arena: the player dies (`hurt` → `finishArena`) | +1 run (defeat) | the arena run ends; a repeated finish adds nothing (`run.ended`) |
| Story / linear: the player dies | +0 runs | the death counts in `deaths`, the player respawns, the same run (same run id) continues |
| Story win (`win`) | +1 run (victory) | only the first `win()` of a run; a new story run has a new run id and counts again |
| Linear win (`finishLinear`) | +1 run (victory) | once per run (`run.won`) |
| Closing the tab / Obsidian mid-run | +0 | the run stays saved with its run id and time; continuing it keeps one run |
| "Start over" on a saved run with play time | +1 run (abandoned) | one session; starting over an untouched run adds nothing |
| Repeat / crash recovery | +0 | the journaled result is resent with the same op id `hv:<runId>:final`; the server deduplicates |

The session duration is the active play time under the account that finishes the run. The server has no outcome
field yet, so victory, defeat and abandoned count equally as runs (see CHANGELOG).
