// How HELLVAULT (plugin id "vault-shards", Doom-like shooter: story, linear path, endless arena) connects to OBSIGAMA.
// Based on its real structure (HELLVAULT 2.0.1, src/main.ts + src/game/*):
//   data.progress.stats        cumulative counters: kills, k_<enemy>, deaths, wins, linear_wins, max_shards, ...
//   data.progress.achievements { id: timestamp }, data.progress.lore = found Codex ids ("d..." = diary pages)
//   data.records               top-10 arena runs { wave, reached, kills, time, difficulty, date }
// Run ends: Game.win() (story), Game.finishLinear() (linear path), Game.finishArena() (arena death).
// The game keeps working exactly the same without OBSIGAMA; this file only reads its data.

import { Notice, Plugin, Setting } from "obsidian";
import { addConnectSetting, pluginFileStorage, SClient, statusText, type SdkStorage, type GameManifest, type SdkLang } from "./sdk/index";
import manifestJson from "./obsigama-manifest.json";

const manifest = manifestJson as GameManifest;
const DEFS = manifest.stats!;
/** counters we read from progress.stats and send as deltas (runs/playtime/arena_runs are added by us) */
const SUM = DEFS.filter((s) => (s.agg === "sum" || s.agg === "count") && !["runs", "playtime_ms", "arena_runs"].includes(s.id)).map((s) => s.id);
/** flags and per-run maxima, sent as values, clamped to the manifest max (k_boss is incremented per boss kill) */
const MAXS = DEFS.filter((s) => s.agg === "max" && !["lore_pages", "best_arena_wave"].includes(s.id)).map((s) => ({ id: s.id, max: s.max ?? Infinity }));

/** Shapes from HELLVAULT src/game/types.ts (only what we use). */
interface ArenaRecord { wave: number; kills: number; time: number }
/** A saved run as stored in data.runs[mode] (only the fields used here). */
export interface SavedRun { mode?: string; time?: number; kills?: number; completedWave?: number; won?: boolean; ended?: boolean }

/**
 * OBSIGAMA's own record of HELLVAULT runs, kept in obsigama-runs.json (+ .bak) next to obsigama-sync.json.
 * It never touches the game's data.json. For every mode it remembers the current run and how much of that run's
 * active time was already reported in sessions, so a run is finalized once and its time is counted once.
 */
interface RunRecord {
  /** run counter of this mode; increments when a new run starts */
  n: number;
  /** the run ended (victory/defeat) or was discarded (abandoned) and its session was queued */
  finalized: boolean;
  /** active time of this run already reported in sessions, ms (time-only checkpoints) */
  reportedMs: number;
  /** observed run.time (s), used to recognise the same saved run */
  seenTime: number;
  /** observed saved object, used to recognise the same saved run */
  seen: SavedRun | null;
  /** fingerprints of saved runs already finalized as abandoned (a repeated or stale discard is ignored) */
  closed?: string[];
}

/** Identity of a saved run for duplicate detection: its progress fields, without position. */
function fingerprint(s: SavedRun | null | undefined): string {
  if (!s) return "";
  const o = s as Record<string, unknown>;
  return JSON.stringify([o.mode ?? "", o.time ?? 0, o.kills ?? 0, o.deaths ?? 0, o.wave ?? 0, o.completedWave ?? 0, Array.isArray(o.shards) ? o.shards.length : 0, Array.isArray(o.taken) ? o.taken.length : 0, o.difficulty ?? ""]);
}
interface RunLog { v: 1; modes: Partial<Record<RunKind, RunRecord>> }
const MODES: RunKind[] = ["story", "linear", "arena"];

type DataWithRuns = HellvaultData & { run?: SavedRun | null; runs?: Partial<Record<RunKind, SavedRun | null>> };

interface HellvaultData {
  progress: { achievements: Record<string, number>; stats: Record<string, number>; lore: string[] };
  records: ArenaRecord[];
}
export type RunKind = "story" | "linear" | "arena";
/** Game.run fields we use: kills and time (seconds) of this run, completedWave for the arena. */
export interface RunInfo { kills: number; time: number; completedWave?: number }

const pages = (d: HellvaultData) => d.progress.lore.filter((l) => l.startsWith("d")).length;
const bestWave = (d: HellvaultData) => d.records.reduce((m, r) => Math.max(m, r.wave || 0), 0);

export class HellvaultObsigama {
  client!: SClient;
  /** progress.stats at the moment of the last report; deltas are computed against it */
  private base: Record<string, number> = {};
  /** Active simulation time not yet reported to the SDK, in milliseconds. */
  private activeMs = 0;
  private runStore: SdkStorage | null = null;
  private log: RunLog = { v: 1, modes: {} };
  /** The mode of the run that is loaded in the open view and may be played; null when no view shows a run. */
  private current: RunKind | null = null;
  private logWrites: Promise<void> = Promise.resolve();

  /** VaultShardsPlugin.onload(), right after `this.data = mergeData(...)`. Never throws. */
  static async init(plugin: Plugin, data: HellvaultData): Promise<HellvaultObsigama> {
    const me = new HellvaultObsigama();
    me.client = await SClient.create({ plugin, manifest });
    await me.loadRunLog(plugin);
    me.client.importTotals(HellvaultObsigama.totals(data)); // idempotent backfill of earlier progress
    me.rebase(data);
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

  /** After "reset all progress" in the settings tab: start counting from the new (empty) data. */
  /** "Reset all progress" deletes the saved runs: they are dropped without a session. */
  resetRuns(): void {
    for (const m of MODES) this.log.modes[m] = { n: (this.log.modes[m]?.n ?? 0) + 1, finalized: true, reportedMs: 0, seenTime: 0, seen: null };
    this.current = null;
    this.saveRunLog();
  }

  rebase(d: HellvaultData): void {
    this.flushActiveTime();
    this.base = { ...d.progress.stats };
    this.activeMs = 0;
  }

  private collect(d: HellvaultData): Record<string, number> {
    const s = d.progress.stats;
    const out: Record<string, number> = { lore_pages: pages(d), best_arena_wave: bestWave(d) };
    for (const id of SUM) {
      const delta = (s[id] || 0) - (this.base[id] || 0);
      if (delta > 0) out[id] = delta;
    }
    for (const { id, max } of MAXS) if (s[id]) out[id] = Math.min(s[id], max);
    this.base = { ...s };
    return out;
  }

  /** Called only while the game is actively updating a run, never in menus or on pause. */
  recordActiveTime(seconds: number): void {
    if (Number.isFinite(seconds) && seconds > 0) this.activeMs += seconds * 1000;
  }

  private takeActiveTime(): number {
    const wholeMs = Math.floor(this.activeMs);
    this.activeMs -= wholeMs;
    return wholeMs;
  }

  /** Record unfinished active time without creating a run or making a network request. */
  flushActiveTime(): void {
    this.observeCurrent();
    let remaining = this.takeActiveTime();
    const maxDelta = 14_400_000;
    while (remaining > 0) {
      const part = Math.min(remaining, maxDelta);
      this.client.reportStat("playtime_ms", part);
      remaining -= part;
    }
  }

  /**
   * Call once when a run ends, AFTER the game updated its own data:
   *   story  -> end of Game.win() (only when `first` is true, so a replayed win screen does not count twice)
   *   linear -> end of Game.finishLinear()
   *   arena  -> end of Game.finishArena() (after the record was pushed)
   * One lightweight request when "Подключить к OBSIGAMA" is on; otherwise it is only queued locally.
   */
  endRun(d: HellvaultData, kind: RunKind, run: RunInfo): void {
    const m = MODES.includes(kind) ? kind : "story";
    const r = this.rec(m);
    if (r.finalized) {
      // this run already has its session (for example it was finalized before a restart): never count it twice
      this.flushActiveTime();
      for (const [id, v] of Object.entries(this.collect(d))) this.client.reportStat(id, v);
      return;
    }
    r.finalized = true;
    let activeMs = this.takeActiveTime();
    // The manifest permits at most four hours in each stat event.
    while (activeMs > 14_400_000) {
      this.client.reportStat("playtime_ms", 14_400_000);
      activeMs -= 14_400_000;
    }
    const stats: Record<string, number> = { ...this.collect(d), runs: 1, playtime_ms: activeMs };
    // The run's own clock excludes pauses and survives closing and reopening the view.
    const totalMs = Number.isFinite(run.time) ? HellvaultObsigama.ms(run.time) : 0;
    // time of this run already reported by an earlier session (none in this version) is not reported again
    const durationMs = Math.max(0, totalMs - r.reportedMs);
    r.reportedMs = totalMs;
    r.seenTime = Number.isFinite(run.time) ? Math.max(0, run.time) : 0;
    this.saveRunLog();
    const scores: Record<string, number> = {};
    if (kind === "arena") {
      stats.arena_runs = 1;
      scores.arena_wave = Math.max(0, Math.floor(run.completedWave || 0));
      if (run.kills > 0) scores.arena_kills = Math.floor(run.kills);
    }
    if (kind === "story" && run.time >= 60) scores.fastest_win_s = Math.round(run.time);
    // All 21 HELLVAULT achievements are stat rules in the manifest: the SDK and the server unlock them
    // from the stats above, so no achievement ids are sent (claims for rule achievements would be rejected).
    void this.client.endRun({ durationMs, stats, scores });
  }

  /** ShardsView.onClose(): progress made in an unfinished run is queued (no network, not counted as a run). */
  flushPartial(d: HellvaultData): void {
    this.observe(HellvaultObsigama.currentSaved(d as DataWithRuns, this.current));
    this.flushActiveTime();
    for (const [id, v] of Object.entries(this.collect(d))) this.client.reportStat(id, v);
  }

  // ---------- Run sessions: victory / defeat / abandoned ----------
  //
  // A HELLVAULT run is saved per mode and can be continued later, so leaving a run (menu, closing the tab, closing
  // or crashing Obsidian) does not end it. A run gets exactly one session when it really ends:
  //   victory   - story win (first time) or linear path win
  //   defeat    - arena death
  //   abandoned - the saved unfinished run is discarded with "Start over"
  // The session duration is the run's own clock (run.time), which counts only active play and survives restarts.
  // The record in obsigama-runs.json makes sure a run is finalized only once, also across restarts.

  private async loadRunLog(plugin: Plugin): Promise<void> {
    try {
      this.runStore = pluginFileStorage(plugin, "obsigama-runs.json");
      const raw = (await this.runStore.load()) as Partial<RunLog> | null;
      if (raw && raw.v === 1 && raw.modes && typeof raw.modes === "object") {
        const modes: RunLog["modes"] = {};
        for (const m of MODES) {
          const r = raw.modes[m] as Partial<RunRecord> | undefined;
          if (r && typeof r === "object") modes[m] = { n: Number(r.n) || 1, finalized: Boolean(r.finalized), reportedMs: Number(r.reportedMs) || 0, seenTime: Number(r.seenTime) || 0, seen: null, closed: Array.isArray(r.closed) ? r.closed.filter((x) => typeof x === "string").slice(-8) : [] };
        }
        this.log = { v: 1, modes };
      }
    } catch (e) {
      console.warn("[HELLVAULT] OBSIGAMA run log", e);
    }
  }

  private saveRunLog(): void {
    const store = this.runStore;
    if (!store) return;
    const copy = JSON.parse(JSON.stringify(this.log)) as RunLog;
    this.logWrites = this.logWrites.then(() => store.save(copy)).catch((e) => console.warn("[HELLVAULT] OBSIGAMA run log save", e));
  }

  private rec(mode: RunKind): RunRecord {
    let r = this.log.modes[mode];
    if (!r) {
      // First time this mode is seen: an existing saved run (from before this version) is tracked as it is.
      r = { n: 1, finalized: false, reportedMs: 0, seenTime: 0, seen: null };
      this.log.modes[mode] = r;
    }
    return r;
  }

  private static modeOf(mode: unknown, saved?: SavedRun | null): RunKind {
    const m = (saved && saved.mode) || mode;
    return MODES.includes(m as RunKind) ? (m as RunKind) : "story";
  }

  private static timeOf(saved: SavedRun | null | undefined): number {
    const t = saved?.time;
    return Number.isFinite(t) ? Math.max(0, t as number) : 0;
  }

  private static finished(mode: RunKind, saved: SavedRun | null | undefined): boolean {
    return Boolean(saved) && (mode === "arena" ? Boolean(saved!.ended) : Boolean(saved!.won));
  }

  private static ms(seconds: number): number {
    return Math.max(0, Math.min(Math.round(seconds * 1000), 86_400_000));
  }

  /**
   * A view loaded a run of `mode`: `saved` is the saved run that was continued, or null for a new run.
   * `startup` is true when Obsidian restored the view at startup; then only the main menu is shown and the loaded
   * run is not marked as continued. Loading or continuing a run never creates a session.
   */
  viewRun(mode: string, saved: SavedRun | null, startup: boolean): void {
    const m = HellvaultObsigama.modeOf(mode, saved);
    try {
      if (startup) return;
      const r = this.rec(m);
      if (!saved) {
        // a new run: the previous one of this mode ended, was discarded, or never started
        if (r.seenTime > 0 || r.finalized) r.n += 1;
        r.finalized = false;
        r.reportedMs = 0;
        r.seenTime = 0;
        r.seen = null;
      } else {
        const t = HellvaultObsigama.timeOf(saved);
        const known = r.seenTime > 0 || r.finalized;
        const same = saved === r.seen || !known || t + 0.001 >= r.seenTime;
        if (!same) {
          // another saved run than the tracked one (for example a save restored from a backup)
          r.n += 1;
          r.reportedMs = 0;
          r.finalized = HellvaultObsigama.finished(m, saved);
        } else if (HellvaultObsigama.finished(m, saved)) {
          r.finalized = true;
        }
        r.seen = saved;
        r.seenTime = t;
      }
      this.current = m;
      this.saveRunLog();
    } catch (e) {
      console.warn("[HELLVAULT] OBSIGAMA run view", e);
    }
  }

  /** Remember the active time of the run in the open view (called on pause, close and unload). */
  private observe(saved: SavedRun | null | undefined, m: RunKind | null = this.current): void {
    if (!m || !saved) return;
    const r = this.rec(m);
    const t = HellvaultObsigama.timeOf(saved);
    if (r.seen !== saved || t !== r.seenTime) {
      r.seen = saved;
      if (!r.finalized || t > r.seenTime) r.seenTime = t;
      this.saveRunLog();
    }
  }

  private static currentSaved(d: { run?: SavedRun | null; runs?: Partial<Record<RunKind, SavedRun | null>> } | null | undefined, m: RunKind | null): SavedRun | null {
    if (!d || !m) return null;
    return (d.runs && d.runs[m]) || (d.run && HellvaultObsigama.modeOf(d.run.mode, d.run) === m ? d.run : null) || null;
  }

  private observeCurrent(): void {
    /* the current run is observed from the saved data in flushPartial; pauses are observed lazily there */
  }

  /** The saved unfinished run of `mode` was discarded by "Start over": it is an abandoned run. */
  discardRun(d: HellvaultData & { run?: SavedRun | null; runs?: Partial<Record<RunKind, SavedRun | null>> }, mode: string, saved: SavedRun): void {
    const m = HellvaultObsigama.modeOf(mode, saved);
    try {
      const r = this.rec(m);
      if (HellvaultObsigama.finished(m, saved)) {
        // a finished run (story/linear win screen) that is replaced: already counted as a victory
        r.finalized = true;
        this.saveRunLog();
        return;
      }
      if (r.finalized) return; // already finalized: never count a run twice
      const fp = fingerprint(saved);
      if ((r.closed ?? []).includes(fp)) return; // this saved run was already counted as abandoned
      r.closed = [...(r.closed ?? []), fp].slice(-8);
      // the saved run clock is the durable active time; it is written by the game on every pause and save
      const total = Math.max(HellvaultObsigama.timeOf(saved), r.seen === saved ? r.seenTime : 0);
      const pending = Math.max(0, HellvaultObsigama.ms(total) - r.reportedMs);
      r.finalized = true;
      r.reportedMs = HellvaultObsigama.ms(total);
      r.seenTime = total;
      r.seen = null;
      // one session for the abandoned run, with its active time; no "runs" stat: that stat counts finished runs
      if (total > 0) void this.client.endRun({ durationMs: pending, stats: {}, scores: {} });
      // stat deltas earned in the abandoned run are reported as before
      if (d) for (const [id, v] of Object.entries(this.collect(d))) this.client.reportStat(id, v);
      this.saveRunLog();
    } catch (e) {
      console.warn("[HELLVAULT] OBSIGAMA discarded run", e);
    }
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
