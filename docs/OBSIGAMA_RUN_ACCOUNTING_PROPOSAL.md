# Proposal: run accounting for OBSIGAMA games (design only)

Status: proposal for discussion. Nothing here changes the SDK, the server, the schema or production.
Production stays on migration 7. Any schema step below would come after v8/v9 and needs a separate decision.

## 1. What exists today (SDK 0.2.0, server v7)

| Area | Current behaviour / limit |
|---|---|
| Session event | `session { durationMs }`; one session = one run (`play_sessions.runs`); server clamps `durationMs` to 86 400 000 ms (24 h) |
| Roll-ups | SDK may roll many queued sessions into `sessions { count, durationMs, longestMs, day }` (queue over 500 events) |
| Stat deltas | `playtime` stat `maxDelta` 14 400 000 ms (4 h) per event; bigger deltas are split by the SDK |
| Batches | ≤ 200 events and ≤ 256 KB per `ingest_batch_v2` call; rate limit applies |
| Idempotency | `ingest_log (user_id, idem)` dedups resends; rows may be pruned after 30 days; idem ≤ 64 chars |
| SDK keys | `newIdem()` random per event; a queued event keeps its key across restarts and resends |
| SDK save | `persist()` swallows write errors; `endRun()` resolves even if nothing reached the disk |
| Queue | `MAX_QUEUE` 2000, `MAX_BATCH` 200, `ROLLUP_AT` 500 |
| Outcome | not in the protocol; `play_sessions` has no outcome column |
| Replay | planned `my_replay` uses per-UTC-day roll-ups of `play_sessions` (time lands on the day of `client_at`) |
| Accounts | events carry `acct`; unassigned events need "Add to @user" or the consent dialog |

Consequences: a run longer than 24 h is clamped; a run spanning midnight puts all time on the finishing day;
a lost save after `endRun()` is invisible to the game; a retried logical operation gets new random keys.

## 2. Target model

1. **Persistent run id** (`runId`, UUID) created by the game when a new run starts, stored in the game save,
   never reused, independent of time and values. Old saves get one by an additive migration. (Done in HELLVAULT PR #2.)
2. **Operation ids**: every logical operation has a deterministic id, e.g. `hv:<runId>:final`,
   `hv:<runId>:cp:<n>`. All event keys derive from it (`<opId>#<n>`), so a retry is byte-identical for the server.
3. **Idempotent active-time checkpoints**: while a run is in progress the game periodically (and on pause/close)
   reports the active time since the last checkpoint as a *time-only* event (`runs = 0`), keyed by `hv:<runId>:cp:<n>`.
   Time reaches the profile and Replay on the day it was played, and long runs never hit the 24 h clamp.
4. **Separate completed-runs counter**: the final operation adds `runs = 1` with the outcome and only the time
   since the last checkpoint, so finalization never doubles time.
5. **Outcome** `victory | defeat | abandoned`; historical sessions keep `outcome = null` (never invented).
6. **Unfinished saved runs**: a saved run is just a run without a final operation; continuing reuses the runId;
   "Start over" finalizes it as `abandoned`.
7. **Ownership**: each checkpoint carries the account it was played under (`acct`), exactly like today's events.
   Time is never moved between accounts; unassigned time keeps the existing "Add to @user"/consent path.

## 3. SDK extension (separate shared change, not in the games)

Prepared as a local patch against ObsiGama `71c8320` (not pushed, not published): `sdk-proposal-opId.patch`.

- `RunResult.opId?: string` (1–48 chars `[A-Za-z0-9:_.-]`): deterministic keys `<opId>#<n>` (stats, scores,
  achievements sorted), fits the 64-char idem limit including split suffixes.
- `state.ops`: last 500 applied opIds, written **in the same file write** as the events → both or neither on disk.
  A repeated `endRun({ opId })` returns `{ duplicate: true }` and queues nothing.
- `endRun()` returns `{ queued, duplicate, saved }`; `saved: false` when the write failed (no longer masked).
- `hasOp(opId)` for the game's recovery path.
- Backward compatible: without `opId` behaviour is unchanged; old state files load (`ops = []`); older SDKs ignore the field.
- Tests: 7 new (same keys / repeated call, identical values on two runs, restart after save, crash before save,
  lost ack, no opId / invalid opId, old state). Whole repo: 164/164 tests, typecheck OK.

With it the HELLVAULT glue could drop the "uncertain" state: on restart it simply calls `endRun({ opId })` again.
Server side needs nothing for this step (existing `ingest_log` dedup).
Limit: dedup depends on `ingest_log` retention (30 days) — a resend after > 30 days could count twice; the local
`ops` set covers the device side.

## 4. Future server step (after v8/v9, needs approval)

Additive, nullable, no rewrite of history:

- `play_sessions.outcome text null check (outcome in ('victory','defeat','abandoned'))`
- `play_sessions.run_id text null` (+ partial unique index `(user_id, game_id, run_id) where runs = 1`)
- protocol: `session { durationMs, runId?, outcome?, runs?: 0|1, day? }` — `runs = 0` = checkpoint, accepted by
  servers that understand it; older servers keep today's behaviour (games must only send it when the hub reports support)
- Replay: sum time per `client_at` day of checkpoints; completed-runs counter from `runs = 1` rows only.
- Keep `sessions` roll-ups for old SDKs; new SDK should not roll up checkpoints of different days into one.
- No backfill: existing rows keep `outcome = null`, `run_id = null`.

## 5. Test scenarios for that design

| # | Scenario | Expected |
|---|---|---|
| T1 | Two runs with identical time/kills | 2 runs, time summed |
| T2 | Continue after restart | same runId, 1 run at the end |
| T3 | Final retried (crash after SDK save, lost ack, app reopened) | server counts once (same keys) |
| T4 | Crash before SDK save | nothing on disk; retry queues once |
| T5 | SDK write error | `saved: false`, game shows error, retries later |
| T6 | Run 30 h over 3 days | checkpoints per day; no 24 h clamp; Replay shows 3 days |
| T7 | Run across midnight, finished next day | time split by checkpoint day; final adds only tail time |
| T8 | Account A → B during a run | A's checkpoints for A, B's for B; run counted for the finishing account only |
| T9 | Run started without account, later connected | earlier time unassigned until explicit assignment |
| T10 | Abandoned (Start over) | `outcome = abandoned`, counted as run, time not doubled |
| T11 | Old SDK/old game | unchanged behaviour, `outcome = null` |
| T12 | Historical sessions | never get an outcome |
| T13 | Queue > 500 events offline | roll-ups never merge different days / checkpoint and final |
| T14 | Resend after 30+ days offline | local `ops` prevents device duplicates; documented server window |
