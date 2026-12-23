# Proposal: run accounting for OBSIGAMA games (design only)

Status: proposal for discussion. Nothing here changes the SDK, the server, the schema or production.
Production stays on migration 7. Any schema step below would come after v8/v9 and needs a separate decision.

## 1. What exists today (SDK 0.2.0 / 0.2.1, server v7)

| Area | Current behaviour / limit |
|---|---|
| Session event | `session { durationMs }`; one session = one run (`play_sessions.runs`); server clamps `durationMs` to 86 400 000 ms (24 h) |
| Roll-ups | SDK may roll many queued sessions into `sessions { count, durationMs, longestMs, day }` (queue over 500 events) |
| Stat deltas | `playtime` stat `maxDelta` 14 400 000 ms (4 h) per event; bigger deltas are split by the SDK |
| Batches | ≤ 200 events and ≤ 256 KB per `ingest_batch_v2` call; rate limit applies |
| Idempotency | `ingest_log (user_id, idem)` dedups resends (PK across all games of a user); v7 deletes nothing, the schema comment allows pruning after 30 days, a 180-day retention job is proposed (not enabled); idem ≤ 64 chars |
| SDK keys | 0.2.0: `newIdem()` random per event. 0.2.1: with `opId`, keys `<opId>#n` (deterministic); a queued event keeps its key across restarts and resends; roll-ups get new keys (unsent events only) |
| SDK save | 0.2.0 swallowed write errors. 0.2.1: `endRun()` reports `saved`; nothing is sent before the state is on disk |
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

## 3. SDK 0.2.1 (implemented in the shared SDK, Stage IV-A.4)

Shared SDK branch `stage-1-reliability-security` (ObsiGama PR #1), merged into #2–#4, copied unmodified into both games.
Not published, no tag.

- `RunResult.opId` (1–48 chars `[A-Za-z0-9:_.-]`, unique per player across games): keys `<opId>#<n>` in a fixed order
  (session, stats, scores, achievements, each sorted). With the split suffix of old servers (`.<n>` ≤ 6 chars) keys stay ≤ 64.
- `RunResult.at` / `RunResult.acct`: original time and owner of a repeated operation.
- The op id and a fingerprint of the result are stored in `obsigama-sync.json` **in the same write** as the events.
  `endRun()` returns `{ status, saved, queued, duplicate, conflict }`; `saved: true` only after the disk confirmed it.
  A repeat after a failed write writes again and reports the real result; concurrent calls share one set of events;
  the same id with another result is a `conflict` and changes nothing.
- `getOp()` states: `prepared` (in memory, write running) → `save-failed` (in memory, awaiting a successful write) →
  `queued` (on disk, awaiting sync) → `acknowledged` (server answered for all its events).
- A batch is never submitted before the state that marks it as sent is on disk.
- Retention: an op id is kept while any of its events is queued (roll-ups carry the union of merged op ids) or its
  write is unconfirmed; completed ids are kept ≥ 30 days and as one of the newest 1,000. Rationale: the game repeats
  an operation only from its own pending journal entry, at the next start; 30 days matches the shortest server key
  retention the schema allows, 1,000 covers bursts. Pruning never touches an id that recovery may still need.

HELLVAULT uses it: the full result (`FinalPayload`) is journaled before `endRun()` and repeated verbatim after a crash;
the journal entry becomes final only when `saved` is true. The earlier "uncertain" compromise remains only for entries
written by IV-A.3 test builds (no payload): never sent automatically.

## 3a. Long-term idempotency (server, design)

Fact (v7): dedup = `ingest_log (user_id, idem)`; no deletion yet, but the schema allows pruning after 30 days and a
retention job is planned. A unique `run_id` on the final `play_sessions` row would not protect stat deltas, scores or
time checkpoints resent after the retention. Proposal (after v8/v9, needs approval):

- `logical_ops (user_id, game_id, op_id text, kind text, applied_at, payload_hash)` with PK `(user_id, game_id, op_id)`,
  kept for the life of the account (one small row per run/checkpoint, not per event). `ingest_batch_v3` applies all events
  of one operation in one transaction and records the op once; a later resend of any event of a known op is `duplicate`,
  a different `payload_hash` is `rejected: conflict` (logged, never applied).
- `ingest_log` keeps per-event keys for events without an op (old SDKs) and can then get the planned retention.
- Checkpoint op ids: `<game>:<runId>:cp:<seq>`; final: `<game>:<runId>:final`. A checkpoint covers active time since
  the previous checkpoint of the same run and account; the final op carries only the remainder.

## 3b. Capability negotiation and schema compatibility

- The hub advertises what its server accepts in `PlatformAPI.features` (already used for `batched-events`):
  `ops-v1` (server dedups by op id), `run-outcome` (outcome/run id on sessions), `time-checkpoints` (`runs = 0` time events).
  The hub derives them from `server_info` (v7 already exposes it); the SDK only sends new fields/events when the feature is
  present, otherwise it sends what v7 understands (session + deltas, keys `<opId>#n`).
- SDK ↔ schema: v7 — op keys as plain idem keys (works today); v8 (levels) and v9 (news/community) do not touch ingest,
  so SDK 0.2.1 works unchanged with them; the run-accounting migration would be a later v10+ with `ops-v1`/`run-outcome`/
  `time-checkpoints`. Old SDKs keep working on every version (additive, nullable columns, old event types unchanged).

## 3c. Calendar days, time zones, long runs, counters

- Time is attributed to the **client local day** of the active play (checkpoint `at` plus the player's UTC offset sent
  with the checkpoint, e.g. `tzOffsetMin`), stored as `day date` per checkpoint; Replay sums per day. Without an offset
  (old SDKs) the UTC day of `client_at` is used, as today. A checkpoint is cut at local midnight (two checkpoints), so one
  checkpoint never spans two days. Server `at` is clamped to "now" (never in the future) as in v7.
- Long runs: checkpoints every ≤ 15 min of active play and at pause/close keep each event far below the 24 h session
  clamp and the 4 h `playtime` `maxDelta`; a 30 h run over 3 days becomes many checkpoints on 3 days, one completed run.
- Separate counters: completed runs = number of final ops (`runs = 1`, outcome set); active time = sum of checkpoint
  and final remainders. Abandoned runs count as completed runs with `outcome = abandoned` (as today, but labelled);
  a run that is never finished contributes time but no completed run.
- Unknown historical outcomes: existing `play_sessions` rows keep `outcome = null` (shown as "unknown"); no backfill and no
  inference from durations or stats.

## 4. Future server step (after v8/v9, needs approval)

Additive, nullable, no rewrite of history:

- `play_sessions.outcome text null check (outcome in ('victory','defeat','abandoned'))`
- `play_sessions.run_id text null` (+ partial unique index `(user_id, game_id, run_id) where runs = 1`) — only a
  safety net for the final row; stat deltas, scores and checkpoints are protected by `logical_ops` (3a)
- protocol: `session { durationMs, runId?, outcome?, runs?: 0|1, day? }` — `runs = 0` = checkpoint, accepted by
  servers that understand it; older servers keep today's behaviour (games must only send it when the hub reports support)
- Replay: sum time per checkpoint `day` (client local day, 3c); completed-runs counter from `runs = 1` rows only.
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
| T14 | Resend after the server key retention | local `ops` prevents device duplicates; with `logical_ops` no server window |
| T15 | Same op id, different payload | SDK: `conflict`, nothing changed; server (`ops-v1`): rejected, logged |
| T16 | Hub without `ops-v1`/`time-checkpoints` | SDK falls back to v7 events, no new fields sent |
| T17 | Player in UTC+14 / UTC−12, run across local midnight | checkpoint split at local midnight, days correct |
