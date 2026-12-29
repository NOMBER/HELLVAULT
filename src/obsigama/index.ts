// How HELLVAULT (plugin id "vault-shards", Doom-like shooter: story, linear path, endless arena) connects to OBSIGAMA.
// Based on its real structure (HELLVAULT 2.0.1, src/main.ts + src/game/*):
//   data.progress.stats        cumulative counters: kills, k_<enemy>, deaths, wins, linear_wins, max_shards, ...
//   data.progress.achievements { id: timestamp }, data.progress.lore = found Codex ids ("d..." = diary pages)
//   data.records               top-10 arena runs { wave, reached, kills, time, difficulty, date }
// Run ends: Game.win() (story), Game.finishLinear() (linear path), Game.finishArena() (arena death).
// The game keeps working exactly the same without OBSIGAMA; this file only reads its data.

import { Notice, Plugin, Setting } from "obsidian";
import { addConnectSetting, pluginFileStorage, PLATFORM_PLUGIN_ID, PROTOCOL_VERSION, SClient, statusText, type GameManifest, type PlatformAPI, type SdkLang, type SdkStorage, type SyncStatus } from "./sdk/index";
import manifestJson from "./obsigama-manifest.json";

const manifest = manifestJson as GameManifest;
const DEFS = manifest.stats!;
/** counters we read from progress.stats and send as deltas (runs/playtime/arena_runs are added by us) */
const SUM = DEFS.filter((s) => (s.agg === "sum" || s.agg === "count") && !["runs", "playtime_ms", "arena_runs"].includes(s.id)).map((s) => s.id);
/** flags and per-run maxima, sent as values, clamped to the manifest max (k_boss is incremented per boss kill) */
const MAXS = DEFS.filter((s) => s.agg === "max" && !["lore_pages", "best_arena_wave"].includes(s.id)).map((s) => ({ id: s.id, max: s.max ?? Infinity }));

/** Per-context baseline of the counters collect() compares against: game stats plus derived lore pages and best wave. */
function baseline(d: HellvaultData): Record<string, number> {
  return { ...d.progress.stats, lore_pages: pages(d), best_arena_wave: bestWave(d) };
}

/** Shapes from HELLVAULT src/game/types.ts (only what we use). */
interface ArenaRecord { wave: number; kills: number; time: number }
/** A saved run as stored in data.runs[mode] (only the fields used here). */
export interface SavedRun { runId?: string; mode?: string; time?: number; kills?: number; completedWave?: number; won?: boolean; ended?: boolean }

interface HellvaultData {
  progress: { achievements: Record<string, number>; stats: Record<string, number>; lore: string[] };
  records: ArenaRecord[];
}
export type RunKind = "story" | "linear" | "arena";
/** Game.run fields we use: kills and time (seconds) of this run, completedWave for the arena, the stable run id. */
export interface RunInfo { kills: number; time: number; completedWave?: number; runId?: string }
export type Outcome = "victory" | "defeat" | "abandoned";

/**
 * OBSIGAMA's record of one HELLVAULT run, keyed by the run id the game stores in the save (`run.runId`).
 *   open      the run can still be played (saved or loaded)
 *   pending   write-ahead: the run's final result (`payload`, immutable) is journaled and is being handed to the SDK
 *             as operation `op`. After a restart it is handed over again with the same op id and the same payload;
 *             the SDK (0.2.1) adds it at most once and the server dedups its keys.
 *   final     the SDK confirmed the result on disk (obsigama-sync.json)
 *   uncertain "pending" written by an earlier test build without a journaled payload (no reliable op id): it may or may
 *             not have been queued, so it is never sent automatically (see docs/OBSIGAMA_RUN_ACCOUNTING_PROPOSAL.md).
 */
interface RunEntry {
  mode: RunKind;
  state: "open" | "pending" | "final" | "uncertain";
  /** the immutable final result, journaled before it is handed to the SDK (pending/final) */
  payload?: FinalPayload;
  /** why a pending result is not final yet ("sdk-save-failed", "conflict"); cleared when final */
  error?: string;
  outcome?: Outcome;
  /** deterministic id of the finalization, for the proposed SDK operation ids: `hv:<runId>:final` */
  op?: string;
  /** active play time of this run per sync context ("acct:<account key>" or "none"), ms */
  ms: Record<string, number>;
  /** context of the latest active play */
  ctx?: string;
  /** session duration handed to the SDK at finalization, ms */
  durationMs?: number;
  /** time of other contexts that was not put into the session (never moved to another account), ms */
  keptMs?: number;
  at: number;
}
/** Everything the SDK operation needs, fixed when the run ends; a repeat never recomputes it from the game or the account. */
export interface FinalPayload {
  v: 1;
  runId: string;
  opId: string;
  mode: RunKind;
  outcome: Outcome;
  durationMs: number;
  /** owner: the account the SDK binds new results to at the end of the run (null = unassigned) */
  acct: string | null;
  /** client time of the result (ms) */
  at: number;
  stats: Record<string, number>;
  scores: Record<string, number>;
  /** active time of this run played under other contexts (not in this session), ms per context */
  keep: Record<string, number>;
}
/**
 * `kept`: active run time that is in no session, per context ("acct:<key>", "none", "unattributed"), ms. It is a durable
 * local record (never pruned with the run entries), never sent to another account and not shown as profile statistics.
 */
interface RunLog { v: 2; runs: Record<string, RunEntry>; lastLinked: string | null; kept: Record<string, number> }
const MODES: RunKind[] = ["story", "linear", "arena"];
const MAX_FINAL_ENTRIES = 50;
const LINKED_STATES = new Set<SyncStatus["state"]>(["synced", "pending", "syncing", "error"]);
const OFFLINE_STATES = new Set<SyncStatus["state"]>(["platform-disabled", "not-configured", "no-platform"]);

const pages = (d: HellvaultData) => d.progress.lore.filter((l) => l.startsWith("d")).length;
const bestWave = (d: HellvaultData) => d.records.reduce((m, r) => Math.max(m, r.wave || 0), 0);
const msOf = (seconds: unknown) => (Number.isFinite(seconds) ? Math.max(0, Math.min(Math.round((seconds as number) * 1000), 86_400_000)) : 0);
const modeOf = (mode: unknown, saved?: SavedRun | null): RunKind => {
  const m = (saved && saved.mode) || mode;
  return MODES.includes(m as RunKind) ? (m as RunKind) : "story";
};

/** SDK operation id of a run's final result (1-48 chars [A-Za-z0-9:_.-]); unusual ids from edited saves are hashed. */
export function opIdFor(runId: string): string {
  if (/^[A-Za-z0-9_.-]{1,36}$/.test(runId)) return `hv:${runId}:final`;
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < runId.length; i++) { h1 = Math.imul(h1 ^ runId.charCodeAt(i), 16777619); h2 = Math.imul(h2 ^ runId.charCodeAt(i), 2246822519); }
  return `hv:h${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}:final`;
}
function validPayload(p: unknown, runId: string): p is FinalPayload {
  const x = p as FinalPayload | undefined;
  return !!x && x.v === 1 && x.runId === runId && typeof x.opId === "string" && Number.isFinite(x.durationMs) && Number.isFinite(x.at) &&
    (x.acct === null || typeof x.acct === "string") && !!x.stats && typeof x.stats === "object" && !!x.scores && typeof x.scores === "object";
}

export class HellvaultObsigama {
  client!: SClient;
  /** progress.stats at the moment of the last report; deltas are computed against it */
  private base: Record<string, number> = {};
  /** runs whose frozen payload is in memory but not yet in a confirmed journal write (Stage IV-A.5C) */
  private unjournaled = new Set<string>();
  private retryJournal = new Set<string>();
  /** Active simulation time not yet reported to the SDK, in milliseconds. */
  private activeMs = 0;
  private plugin: Plugin | null = null;
  private data: HellvaultData | null = null;
  private runStore: SdkStorage | null = null;
  private log: RunLog = { v: 2, runs: {}, lastLinked: null, kept: {} };
  /** recovery of pending results found at start-up (for tests and diagnostics) */
  recovery: Promise<void> = Promise.resolve();
  /** run id of the run loaded in the open view (null in the start menu after a restart) */
  private currentRun: string | null = null;
  /** sync context new events are bound to right now */
  private ctx = "none";
  private logWrites: Promise<void> = Promise.resolve();
  /** finalizations whose write-ahead record could not be saved: retried, never reported as done */
  private retry: Array<() => Promise<void>> = [];
  /** last error of the run record file; shown in the console and as a notice, never hidden */
  lastRunLogError: string | null = null;

  /** VaultShardsPlugin.onload(), right after `this.data = mergeData(...)`. Never throws. */
  static async init(plugin: Plugin, data: HellvaultData, opts: { storage?: SdkStorage } = {}): Promise<HellvaultObsigama> {
    const me = new HellvaultObsigama();
    me.plugin = plugin;
    me.data = data;
    me.client = await SClient.create({ plugin, manifest });
    await me.loadRunLog(plugin, opts.storage);
    // Results journaled before a crash are handed to the SDK again first (same op id, same payload), so their local
    // stats are applied before the backfill below compares totals.
    me.recovery = me.recoverPending();
    me.client.importTotals(HellvaultObsigama.totals(data)); // idempotent backfill of earlier progress
    me.rebase(data);
    me.ctx = me.contextNow();
    me.client.on("status", () => me.onStatus());
    me.client.on("badge", (b) => new Notice(`Значок OBSIGAMA: ${b.name}`, 6000));
    return me;
  }

  static totals(d: HellvaultData) {
    const s = d.progress.stats;
    const stats: Record<string, number> = { lore_pages: pages(d), best_arena_wave: bestWave(d) };
    for (const id of SUM) if (s[id]) stats[id] = s[id];
    for (const { id, max } of MAXS) if (s[id]) stats[id] = Math.min(s[id], max);
    const best: Record<string, number> = {};
    if (bestWave(d) > 0) best.arena_wave = bestWave(d);
    const k = d.records.reduce((m, r) => Math.max(m, r.kills || 0), 0);
    if (k > 0) best.arena_kills = k;
    if (s.best_time >= 60) best.fastest_win_s = s.best_time;
    return { stats, best, achievements: d.progress.achievements };
  }

  /** "Reset all progress" deletes the saved runs: they are dropped without a session. */
  resetRuns(): void {
    for (const e of Object.values(this.log.runs)) if (e.state === "open") { e.state = "final"; e.at = Date.now(); }
    this.currentRun = null;
    this.saveRunLog();
  }

  /** After "reset all progress" in the settings tab: start counting from the new (empty) data. */
  rebase(d: HellvaultData): void {
    this.flushActiveTime();
    this.data = d;
    this.base = baseline(d);
    this.activeMs = 0;
  }

  /**
   * What the current sync context earned since its baseline (Stage IV-A.5C): sums as deltas, and maxima / flags
   * (records, zones, items, lore pages, best wave) only when they rose while this context played. The device-wide
   * values of earlier play (another account, or before the link) are never sent as this account's: they reach an account
   * only through the backfill the player allowed (importTotals + the SDK snapshot after the consent dialog).
   */
  private collect(d: HellvaultData): Record<string, number> {
    this.data = d;
    const now = baseline(d);
    const out: Record<string, number> = {};
    for (const id of SUM) {
      const delta = (now[id] || 0) - (this.base[id] || 0);
      if (delta > 0) out[id] = delta;
    }
    for (const { id, max } of [...MAXS, { id: "lore_pages", max: 12 }, { id: "best_arena_wave", max: 1000 }]) {
      if ((now[id] || 0) > (this.base[id] || 0)) out[id] = Math.min(now[id], max);
    }
    this.base = now;
    return out;
  }

  // ---------- Sync context: which account new events are bound to ----------

  private platform(): PlatformAPI | null {
    try {
      const app = this.plugin?.app as { plugins?: { getPlugin?(id: string): unknown } } | undefined;
      const api = (app?.plugins?.getPlugin?.(PLATFORM_PLUGIN_ID) as { api?: PlatformAPI } | null | undefined)?.api;
      return api && api.protocol === PROTOCOL_VERSION ? api : null;
    } catch {
      return null;
    }
  }

  /**
   * Mirrors how the SDK binds new events: to the linked account while it is signed in (or while OBSIGAMA is
   * offline), otherwise to no account ("none": unassigned, the player decides later).
   */
  private contextNow(): string {
    let st: SyncStatus["state"];
    try { st = this.client.getStatus().state; } catch { return "none"; }
    if (LINKED_STATES.has(st)) {
      let key: string | null = null;
      try { const ps = this.platform()?.getStatus(); key = ps ? ps.accountKey ?? ps.userId ?? null : null; } catch { key = null; }
      if (!key) return this.log.lastLinked ? "acct:" + this.log.lastLinked : "none";
      if (this.log.lastLinked !== key) { this.log.lastLinked = key; this.saveRunLog(); }
      return "acct:" + key;
    }
    if (OFFLINE_STATES.has(st) && this.log.lastLinked) return "acct:" + this.log.lastLinked;
    return "none";
  }

  /** The account or sign-in changed: what was played before belongs to the previous context and is not moved. */
  private onStatus(): void {
    const next = this.contextNow();
    if (next === this.ctx) return;
    // Unreported active time and stat deltas of the previous context would be bound to the new one: keep them out of
    // OBSIGAMA (the game keeps its own progress; the run keeps the time in the previous context's bucket).
    this.activeMs = 0;
    if (this.data) this.base = baseline(this.data);
    this.ctx = next;
    if (this.currentRun && this.log.runs[this.currentRun]) this.log.runs[this.currentRun].ctx = next;
  }

  /** Called only while the game is actively updating a run, never in menus or on pause. */
  recordActiveTime(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    this.activeMs += seconds * 1000;
    const e = this.currentRun ? this.log.runs[this.currentRun] : undefined;
    if (e && e.state === "open") {
      e.ms[this.ctx] = (e.ms[this.ctx] || 0) + seconds * 1000;
      e.ctx = this.ctx;
    }
  }

  private takeActiveTime(): number {
    const wholeMs = Math.floor(this.activeMs);
    this.activeMs -= wholeMs;
    return wholeMs;
  }

  /** Record unfinished active time without creating a run or making a network request. */
  flushActiveTime(): void {
    let remaining = this.takeActiveTime();
    const maxDelta = 14_400_000;
    while (remaining > 0) {
      const part = Math.min(remaining, maxDelta);
      this.client.reportStat("playtime_ms", part);
      remaining -= part;
    }
    if (this.currentRun) this.saveRunLog(); // persist the per-context time of the open run on every pause
  }

  /** ShardsView.onClose(): progress made in an unfinished run is queued (no network, not counted as a run). */
  flushPartial(d: HellvaultData): void {
    this.flushActiveTime();
    for (const [id, v] of Object.entries(this.collect(d))) this.client.reportStat(id, v);
    void this.runRetries();
  }

  // ---------- Run records ----------

  private async loadRunLog(plugin: Plugin, storage?: SdkStorage): Promise<void> {
    try {
      this.runStore = storage ?? pluginFileStorage(plugin, "obsigama-runs.json");
      const raw = (await this.runStore.load()) as Partial<RunLog> | null;
      if (raw && raw.v === 2 && raw.runs && typeof raw.runs === "object") {
        const runs: Record<string, RunEntry> = {};
        for (const [id, e] of Object.entries(raw.runs)) {
          if (!e || typeof e !== "object" || !MODES.includes(e.mode)) continue;
          const recoverable = e.state === "pending" && validPayload(e.payload, id);
          const state = e.state === "pending" ? (recoverable ? "pending" : "uncertain") : (["open", "final", "uncertain"].includes(e.state) ? e.state : "open");
          runs[id] = { ...e, state, ms: e.ms && typeof e.ms === "object" ? { ...e.ms } : {} };
        }
        const kept: Record<string, number> = {};
        if (raw.kept && typeof raw.kept === "object") for (const [k, v] of Object.entries(raw.kept)) if (Number.isFinite(v) && (v as number) > 0) kept[k] = v as number;
        this.log = { v: 2, runs, lastLinked: typeof raw.lastLinked === "string" ? raw.lastLinked : null, kept };
        if (Object.values(runs).some((e) => e.state === "uncertain")) this.saveRunLog();
      }
      // v1 (an unreleased draft keyed by mode) and missing files start empty: saved runs are picked up by run id.
    } catch (e) {
      this.reportRunLogError(e);
    }
  }

  private reportRunLogError(e: unknown): void {
    this.lastRunLogError = String((e as Error)?.message ?? e);
    console.warn("[HELLVAULT] OBSIGAMA run record", e);
  }

  private prune(): void {
    const finals = Object.entries(this.log.runs).filter(([, e]) => e.state === "final").sort((a, b) => a[1].at - b[1].at);
    for (const [id] of finals.slice(0, Math.max(0, finals.length - MAX_FINAL_ENTRIES))) delete this.log.runs[id];
  }

  /** Queue a save of the run records; resolves when written, rejects on a write error (never reported as success). */
  private saveRunLog(): Promise<void> {
    const store = this.runStore;
    if (!store) return Promise.reject(new Error("no run record storage"));
    this.prune();
    const copy = JSON.parse(JSON.stringify(this.log)) as RunLog;
    // pending payloads contained in this copy are durable once it is written
    const inCopy = [...this.unjournaled].filter((id) => copy.runs[id]?.state === "pending" && copy.runs[id]?.payload);
    const write = this.logWrites.then(() => store.save(copy)).then(() => { for (const id of inCopy) this.unjournaled.delete(id); });
    this.logWrites = write.then(() => { this.lastRunLogError = null; }, (e) => this.reportRunLogError(e));
    return write;
  }

  private entry(runId: string, mode: RunKind): RunEntry {
    let e = this.log.runs[runId];
    if (!e) {
      e = { mode, state: "open", ms: {}, at: Date.now() };
      this.log.runs[runId] = e;
    }
    return e;
  }

  /**
   * A view loaded a run of `mode` (`runId` is the run's stable id; `saved` the continued save or null for a new run).
   * `startup`: Obsidian restored the view and only the start menu shows. Loading or continuing never creates a session.
   */
  viewRun(mode: string, saved: SavedRun | null, startup: boolean, runId?: string): void {
    try {
      if (startup) { this.currentRun = null; return; }
      const id = runId || saved?.runId;
      if (!id) { this.currentRun = null; return; }
      const m = modeOf(mode, saved);
      const e = this.entry(id, m);
      const already = this.currentRun === id && e.state === "open";
      if (saved && (m === "arena" ? saved.ended : saved.won) && e.state === "open") e.state = "final"; // already counted
      e.at = Date.now();
      this.currentRun = id;
      if (!already) this.saveRunLog().catch(() => {});
    } catch (e) {
      console.warn("[HELLVAULT] OBSIGAMA run view", e);
    }
  }

  /**
   * The single session of a run. Write-ahead protocol (SDK 0.2.1 operations):
   *   1. the complete result (payload) is fixed and the record is saved as "pending" with it (if that write fails:
   *      nothing is sent, the run stays open and the step is retried later);
   *   2. the SDK applies it as operation `hv:<runId>:final` and confirms the write of obsigama-sync.json;
   *   3. the record is saved as "final".
   * A restart between 1 and 3 repeats step 2 with the journaled payload: never lost, never counted twice.
   * Only the time played in the current sync context goes into the session; time of other contexts stays local (`kept`).
   */
  private async finalize(runId: string, mode: RunKind, outcome: Outcome, totalMs: number, extra: { stats?: Record<string, number>; scores?: Record<string, number> }, d: HellvaultData | null): Promise<boolean> {
    const e = this.entry(runId, mode);
    if (e.state !== "open") return false; // final, pending or uncertain: never a second session
    const ctx = this.ctx;
    const known = Object.values(e.ms).reduce((a, b) => a + b, 0);
    const own = e.ms[ctx] || 0;
    // Run time the record did not see (seconds lost in a crash) belongs to the context of the latest play. If no play
    // was ever recorded (a save from an earlier version), its owner is unknown: that time stays local.
    const unseen = Math.max(0, totalMs - known);
    const durationMs = Math.round(Math.min(totalMs > 0 ? totalMs : Infinity, own + (e.ctx === ctx ? unseen : 0)));
    const keptMs = Math.max(0, Math.round(Math.max(known, totalMs) - durationMs));
    const keep: Record<string, number> = {};
    for (const [c, ms] of Object.entries(e.ms)) if (c !== ctx && ms > 0) keep[c] = Math.round(ms);
    const rest = keptMs - Object.values(keep).reduce((a, b) => a + b, 0);
    if (rest > 0) keep.unattributed = rest;
    const stats: Record<string, number> = { ...(d ? this.collect(d) : {}), ...(extra.stats ?? {}) };
    const payload: FinalPayload = {
      v: 1, runId, opId: opIdFor(runId), mode, outcome, durationMs,
      acct: this.client.accountForNewEvents(), at: Date.now(), stats, scores: { ...(extra.scores ?? {}) }, keep,
    };
    e.state = "pending";
    e.outcome = outcome;
    e.op = payload.opId;
    e.payload = payload;
    e.durationMs = durationMs;
    e.keptMs = keptMs;
    e.at = Date.now();
    // Stage IV-A.5C: from here on the result is frozen. If the journal cannot be written, the SAME payload (owner,
    // time, stats, op id) stays in memory and only its write is retried; it is never recomputed, and nothing is handed
    // to the SDK (so nothing is sent) before the journal holding it is on disk.
    this.unjournaled.add(runId);
    return this.journalThenComplete(runId);
  }

  /** Writes the journal holding the frozen payload of `runId`, then hands it to the SDK. Retried on write errors. */
  private async journalThenComplete(runId: string): Promise<boolean> {
    if (!this.unjournaled.has(runId)) return this.complete(runId);
    try {
      await this.saveRunLog();
    } catch {
      const e = this.log.runs[runId];
      if (e) e.error = "journal-save-failed";
      if (!this.retryJournal.has(runId)) {
        this.retryJournal.add(runId);
        this.retry.push(() => { this.retryJournal.delete(runId); return this.journalThenComplete(runId).then(() => undefined); });
      }
      this.notice("HELLVAULT: не удалось сохранить запись забега для OBSIGAMA. Забег будет отправлен после следующего успешного сохранения.");
      return false;
    }
    return this.complete(runId);
  }

  /** Hands a journaled result to the SDK (first time or after a restart) and marks it final once the SDK saved it. */
  private async complete(runId: string): Promise<boolean> {
    const e = this.log.runs[runId];
    const p = e?.payload;
    if (!e || e.state !== "pending" || !p) return false;
    if (this.unjournaled.has(runId)) return false; // the journal holding this payload is not on disk yet
    if (e.error === "journal-save-failed") delete e.error;
    const r = await this.client.endRun({ opId: p.opId, at: p.at, acct: p.acct, durationMs: p.durationMs, stats: p.stats, scores: p.scores });
    if (e.state !== "pending") return false; // completed meanwhile by a concurrent call
    if (r.saved) {
      e.state = "final";
      delete e.error;
      e.at = Date.now();
      for (const [c, ms] of Object.entries(p.keep ?? {})) this.log.kept[c] = (this.log.kept[c] || 0) + ms;
      await this.saveRunLog().catch(() => {}); // still "pending" on disk if this fails: the repeat is a duplicate
      return true;
    }
    e.error = r.conflict ? "conflict" : "sdk-save-failed";
    this.lastRunLogError = r.conflict ? `run ${runId}: the SDK already has a different result for ${p.opId}` : "obsigama-sync.json could not be written";
    console.warn("[HELLVAULT] OBSIGAMA run result not saved yet:", this.lastRunLogError);
    this.saveRunLog().catch(() => {});
    if (!r.conflict) {
      this.retry.push(() => this.complete(runId).then(() => undefined));
      this.notice("HELLVAULT: не удалось сохранить результат забега для OBSIGAMA. Попытка будет повторена, забег не потеряется и не будет засчитан дважды.");
    }
    return false;
  }

  /** Start-up: pending results journaled before a crash are handed to the SDK again with the same op id and payload. */
  recoverPending(): Promise<void> {
    const ids = Object.entries(this.log.runs).filter(([, e]) => e.state === "pending" && e.payload).map(([id]) => id);
    return Promise.all(ids.map((id) => this.complete(id).catch((err) => { console.warn("[HELLVAULT] OBSIGAMA recovery", err); return false; }))).then(() => undefined);
  }

  /** Active run time that is in no session, per context (local only; not profile statistics). */
  keptLocalTime(): Record<string, number> {
    return { ...this.log.kept };
  }

  private notice(text: string): void {
    try { new Notice(text, 8000); } catch { /* no UI in tests */ }
  }

  private async runRetries(): Promise<void> {
    const tasks = this.retry.splice(0);
    for (const t of tasks) await t().catch(() => {});
  }

  /**
   * Call once when a run ends, AFTER the game updated its own data:
   *   story  -> end of Game.win() (only when `first` is true, so a replayed win screen does not count twice)
   *   linear -> end of Game.finishLinear()
   *   arena  -> end of Game.finishArena() (after the record was pushed)
   * One lightweight request when "Подключить к OBSIGAMA" is on; otherwise it is only queued locally.
   */
  endRun(d: HellvaultData, kind: RunKind, run: RunInfo): Promise<boolean> {
    let activeMs = this.takeActiveTime();
    // The manifest permits at most four hours in each stat event.
    while (activeMs > 14_400_000) {
      this.client.reportStat("playtime_ms", 14_400_000);
      activeMs -= 14_400_000;
    }
    const totalMs = msOf(run.time);
    const stats: Record<string, number> = activeMs > 0 ? { runs: 1, playtime_ms: activeMs } : { runs: 1 };
    const scores: Record<string, number> = {};
    if (kind === "arena") {
      stats.arena_runs = 1;
      scores.arena_wave = Math.max(0, Math.floor(run.completedWave || 0));
      if (run.kills > 0) scores.arena_kills = Math.floor(run.kills);
    }
    if (kind === "story" && run.time >= 60) scores.fastest_win_s = Math.round(run.time);
    const m = modeOf(kind);
    const outcome: Outcome = kind === "arena" ? "defeat" : "victory";
    if (!run.runId) {
      // a caller without run ids (older game code): one session, as in earlier versions
      void this.client.endRun({ durationMs: totalMs, stats: { ...this.collect(d), ...stats }, scores });
      return Promise.resolve(true);
    }
    const e = this.log.runs[run.runId];
    if (e && e.state !== "open") {
      // this run already has its session (for example finalized before a restart): never count it twice
      if (activeMs > 0) this.client.reportStat("playtime_ms", activeMs);
      for (const [id, v] of Object.entries(this.collect(d))) this.client.reportStat(id, v);
      return Promise.resolve(false);
    }
    // All 21 HELLVAULT achievements are stat rules in the manifest: the SDK and the server unlock them
    // from the stats above, so no achievement ids are sent (claims for rule achievements would be rejected).
    return this.finalize(run.runId, m, outcome, totalMs, { stats, scores }, d).catch((err) => { console.warn("[HELLVAULT] OBSIGAMA run end", err); return false; });
  }

  /** The saved unfinished run of `mode` was discarded by "Start over": it is an abandoned run. */
  discardRun(d: HellvaultData, mode: string, saved: SavedRun): Promise<boolean> {
    try {
      const m = modeOf(mode, saved);
      const id = saved?.runId;
      if (!id) return Promise.resolve(false); // a save without id cannot be matched safely: no session
      const e = this.entry(id, m);
      if (m === "arena" ? saved.ended : saved.won) {
        // a finished run (win screen) that is replaced: already counted
        if (e.state === "open") { e.state = "final"; this.saveRunLog().catch(() => {}); }
        return Promise.resolve(false);
      }
      const totalMs = msOf(saved.time);
      if (totalMs <= 0 && Object.keys(e.ms).length === 0) {
        if (e.state === "open") { e.state = "final"; this.saveRunLog().catch(() => {}); }
        return Promise.resolve(false); // never played: no session
      }
      // no "runs" stat: that stat counts finished runs
      return this.finalize(id, m, "abandoned", totalMs, {}, d).catch((err) => { console.warn("[HELLVAULT] OBSIGAMA discarded run", err); return false; });
    } catch (err) {
      console.warn("[HELLVAULT] OBSIGAMA discarded run", err);
      return Promise.resolve(false);
    }
  }

  /** For tests and diagnostics: a copy of the run records. */
  runRecords(): Record<string, RunEntry> {
    return JSON.parse(JSON.stringify(this.log.runs));
  }

  /** In ShardsSettingTab.display(); returns a dispose function for hide(). */
  addSettings(containerEl: HTMLElement, lang: SdkLang = "ru"): () => void {
    new Setting(containerEl).setName("OBSIGAMA").setHeading();
    return addConnectSetting(containerEl, this.client, Setting, { lang });
  }

  statusLine(lang: SdkLang = "ru"): string {
    return statusText(this.client.getStatus(), lang);
  }
}
