// HELLVAULT kill history archive (Stage IV-A.5B). Private local journal: never sent to OBSIGAMA or any server.
// Layout (in the plugin folder): kills/index.json + kills/<shard>.json, each with a .bak copy written first.
//   shard = "<UTC year>-<month>-<chunk>" for dated entries, "unknown-<chunk>" for entries without a reliable time;
//   a chunk holds at most SHARD_MAX entries, so one write never rewrites the whole history.
// Guarantees: no deletion by count; batched, serialized writes; an entry leaves the write buffer only after both
// copies of its shard and the index are written; a damaged copy falls back to the other; a shard whose both copies are
// unreadable is never overwritten (new entries go to a new chunk); migration of the old data.json journal is
// idempotent (content ids) and marked done only after the archive was read back and verified; cleared entries cannot
// come back from an old copy (the index keeps a "cleared before" mark that is applied on every load).
var HV_KILLS = (() => {
  const SHARD_MAX = 5000;
  const FLUSH_MS = 3000;
  const pad = (n) => String(n).padStart(2, "0");
  const validAt = (at) => Number.isFinite(at) && at > 946684800000 && at < 4102444800000; // 2000 .. 2100
  function hash(s) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
  }
  /** Local calendar day (YYYY-MM-DD) of a timestamp in the zone the device uses now; null = unknown date. */
  function dayKey(at) {
    if (!validAt(at)) return null;
    const d = new Date(at);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function monthOf(at) {
    if (!validAt(at)) return "unknown";
    const d = new Date(at);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  }
  /** Keeps only the known fields of an entry (old saves may carry anything). */
  function clean(e) {
    if (!e || typeof e !== "object" || typeof e.type !== "string") return null;
    const s = (v, n) => (typeof v === "string" ? v.slice(0, n) : null);
    return {
      id: s(e.id, 64), type: e.type.slice(0, 40), noteName: s(e.noteName, 300), notePath: s(e.notePath, 1000),
      player: s(e.player, 80), mode: s(e.mode, 20), time: Number.isFinite(e.time) ? Math.max(0, Math.floor(e.time)) : null,
      at: validAt(e.at) ? Math.round(e.at) : null,
    };
  }
  /** Content id of an entry of the old journal: the same entry always gets the same id (k = occurrence of equal ones). */
  function legacyId(e, k) {
    return "L" + hash([e.type, e.noteName, e.notePath, e.player, e.mode, e.time, e.at].join("\u0001")) + "-" + k;
  }

  class KillArchive {
    constructor(adapter, dir, opts = {}) {
      this.a = adapter; this.dir = dir.replace(/\/+$/, "") + "/kills";
      this.now = opts.now || (() => Date.now());
      this.setTimer = opts.setTimer || ((f, ms) => setTimeout(f, ms));
      this.clearTimer = opts.clearTimer || ((h) => clearTimeout(h));
      this.flushMs = opts.flushMs ?? FLUSH_MS;
      this.index = { v: 1, shards: {}, legacy: null, clearedBefore: null, clearedUnknown: false, renames: [] };
      this.shards = new Map();   // key -> entries[] (loaded shards)
      this.broken = new Set();   // shards whose both copies are unreadable: never written
      this.pending = [];         // new entries not yet on disk
      this.chain = Promise.resolve();
      this.timer = null;
      this.seq = 0;
      this.prefix = Math.random().toString(36).slice(2, 7);
      this.lastError = null;
      this.listeners = new Set();
    }
    onChange(cb) { this.listeners.add(cb); return () => this.listeners.delete(cb); }
    changed() { for (const cb of this.listeners) { try { cb(); } catch {} } }
    file(key) { return `${this.dir}/${key}.json`; }

    async readTwo(path) {
      let best = null;
      for (const p of [path, path + ".bak"]) {
        try {
          if (!(await this.a.exists(p))) continue;
          const v = JSON.parse(await this.a.read(p));
          if (v && typeof v === "object" && (!best || (v._seq || 0) > (best._seq || 0))) best = v;
        } catch { /* damaged copy: try the other one */ }
      }
      return best;
    }
    async writeTwo(path, obj) {
      const text = JSON.stringify(obj);
      await this.a.write(path + ".bak", text);
      await this.a.write(path, text);
    }
    async removeTwo(path) {
      for (const p of [path, path + ".bak"]) { try { if (await this.a.exists(p)) await this.a.remove(p); } catch (e) { throw e; } }
    }
    async ensureDir() {
      try { if (!(await this.a.exists(this.dir))) await this.a.mkdir(this.dir); } catch { /* exists or created by write */ }
    }

    /** Loads the index (not the shards). Never throws. */
    async open() {
      try {
        const idx = await this.readTwo(`${this.dir}/index.json`);
        if (idx && idx.v === 1 && idx.shards && typeof idx.shards === "object") {
          this.index = { v: 1, shards: idx.shards, legacy: idx.legacy || null, clearedBefore: Number.isFinite(idx.clearedBefore) ? idx.clearedBefore : null,
            clearedUnknown: !!idx.clearedUnknown, renames: Array.isArray(idx.renames) ? idx.renames : [], _seq: idx._seq || 0 };
        }
      } catch (e) { this.lastError = String(e?.message || e); }
      return this;
    }
    visible(e) {
      if (e.at == null) return !this.index.clearedUnknown;
      return this.index.clearedBefore == null || e.at >= this.index.clearedBefore;
    }
    async loadShard(key) {
      if (this.shards.has(key)) return this.shards.get(key);
      const v = await this.readTwo(this.file(key));
      let list = [];
      if (v && Array.isArray(v.entries)) list = v.entries.map(clean).filter((e) => e && e.id);
      else if (this.index.shards[key]?.n > 0) this.broken.add(key); // listed with entries but unreadable: keep the files
      list = list.filter((e) => this.visible(e));
      this.shards.set(key, list);
      return list;
    }
    async loadAll() {
      for (const key of Object.keys(this.index.shards)) await this.loadShard(key);
    }
    /** Every entry (newest last); loads the shards on first use. */
    async all() {
      await this.chain.catch(() => {});
      await this.loadAll();
      const out = [];
      for (const list of this.shards.values()) for (const e of list) out.push(e);
      for (const e of this.pending) if (this.visible(e)) out.push(e);
      const seen = new Set();
      const uniq = out.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
      uniq.sort((x, y) => (x.at ?? -Infinity) - (y.at ?? -Infinity));
      return uniq;
    }
    count() {
      let n = 0;
      for (const s of Object.values(this.index.shards)) n += s.n || 0;
      return n + this.pending.length;
    }

    /** A new kill. Returns the stored entry. The write is batched; flush() writes now. */
    add(raw) {
      const e = clean(raw);
      if (!e) return null;
      if (!e.id) e.id = `${this.prefix}${(e.at ?? this.now()).toString(36)}${(this.seq++).toString(36)}`;
      this.pending.push(e);
      this.schedule();
      return e;
    }
    schedule() {
      if (this.timer != null) return;
      this.timer = this.setTimer(() => { this.timer = null; void this.flush(); }, this.flushMs);
    }
    /** Writes buffered entries. Serialized; resolves true when everything buffered is on disk. Never throws. */
    flush() {
      if (this.timer != null) { this.clearTimer(this.timer); this.timer = null; }
      const run = this.chain.then(() => this.flushNow());
      this.chain = run.then(() => undefined, () => undefined);
      return run;
    }
    async flushNow() {
      if (!this.pending.length) return true;
      const batch = this.pending.slice();
      try {
        await this.ensureDir();
        const byShard = new Map();
        const ids = new Map();
        for (const e of batch) {
          if (!this.visible(e)) continue;
          const m = monthOf(e.at);
          let key = null;
          for (let c = 0; ; c++) {
            const k = `${m}-${c}`;
            if (this.broken.has(k)) continue;
            const list = byShard.get(k) || (await this.loadShard(k)).slice();
            if (this.broken.has(k)) continue;
            if (!byShard.has(k)) { byShard.set(k, list); ids.set(k, new Set(list.map((x) => x.id))); }
            if (ids.get(k).has(e.id)) { key = null; break; }
            if (list.length < SHARD_MAX) { key = k; break; }
          }
          if (key) { byShard.get(key).push(e); ids.get(key).add(e.id); }
        }
        for (const [k, list] of [...byShard]) {
          const known = this.index.shards[k];
          // unchanged and already listed in the index (a file written by an interrupted batch is listed now)
          if (list.length === (this.shards.get(k) || []).length && (list.length === 0 || (known && known.n === list.length))) byShard.delete(k);
        }
        const idx = JSON.parse(JSON.stringify(this.index));
        for (const [key, list] of byShard) {
          const seqv = (idx.shards[key]?.seq || 0) + 1;
          await this.writeTwo(this.file(key), { v: 1, _seq: seqv, entries: list });
          const ats = list.map((x) => x.at).filter((x) => x != null);
          idx.shards[key] = { n: list.length, seq: seqv, minAt: ats.length ? Math.min(...ats) : null, maxAt: ats.length ? Math.max(...ats) : null };
        }
        idx._seq = (idx._seq || 0) + 1;
        await this.writeTwo(`${this.dir}/index.json`, idx);
        // confirmed: update memory, drop the batch from the buffer
        this.index = idx;
        for (const [key, list] of byShard) this.shards.set(key, list);
        const done = new Set(batch.map((e) => e.id));
        this.pending = this.pending.filter((e) => !done.has(e.id));
        this.lastError = null;
        this.changed();
        if (this.pending.length) this.schedule();
        return true;
      } catch (err) {
        this.lastError = String(err?.message || err);
        console.warn("[HELLVAULT] kill log write failed (kept in memory, retried)", err);
        this.schedule();
        return false;
      }
    }

    /**
     * Copies the old data.json journal (kept there untouched) into the archive. Repeatable: content ids, nothing
     * duplicated. Done only after the archive was read back from disk and every entry was found.
     */
    async migrateLegacy(legacy) {
      const list = Array.isArray(legacy) ? legacy : [];
      const sig = hash(JSON.stringify(list.map((e) => [e?.type, e?.at, e?.time, e?.notePath]))) + ":" + list.length;
      if (this.index.legacy?.done && this.index.legacy.sig === sig) return { imported: 0, verified: true, skipped: true };
      const counts = new Map();
      const entries = [];
      for (const raw of list) {
        const e = clean(raw);
        if (!e) continue;
        const base = legacyId(e, 0).replace(/-0$/, "");
        const k = counts.get(base) || 0; counts.set(base, k + 1);
        e.id = legacyId(e, k);
        entries.push(e);
      }
      const have = new Set((await this.all()).map((e) => e.id));
      const fresh = entries.filter((e) => !have.has(e.id) && this.visible(e));
      for (const e of fresh) this.pending.push(e);
      if (!(await this.flush())) return { imported: 0, verified: false };
      // verify: read everything back from disk with a fresh instance
      const check = await new KillArchive(this.a, this.dir.replace(/\/kills$/, ""), { setTimer: () => null, clearTimer: () => {} }).open();
      const onDisk = new Set((await check.all()).map((e) => e.id));
      const missing = entries.filter((e) => this.visible(e) && !onDisk.has(e.id));
      if (missing.length) { this.lastError = `kill log migration: ${missing.length} entries not found after writing`; return { imported: fresh.length, verified: false }; }
      const idx = JSON.parse(JSON.stringify(this.index));
      idx.legacy = { done: true, sig, n: entries.length, at: this.now() };
      idx._seq = (idx._seq || 0) + 1;
      try { await this.writeTwo(`${this.dir}/index.json`, idx); this.index = idx; } catch (err) { this.lastError = String(err?.message || err); return { imported: fresh.length, verified: false }; }
      return { imported: fresh.length, verified: true };
    }

    /**
     * Deletes kill history entries: all of them, or those before `before` (ms, local midnight of the chosen day).
     * Only this archive changes. Both copies of each touched shard are rewritten or removed, and the index keeps the
     * mark, so an old copy cannot bring entries back. Resolves the number of entries removed.
     */
    async clear(opts = {}) {
      const run = this.chain.then(async () => {
        await this.loadAll();
        const all = opts.before == null;
        const before = all ? this.now() + 1 : opts.before;
        const idx = JSON.parse(JSON.stringify(this.index));
        let removed = 0;
        for (const key of Object.keys(idx.shards)) {
          if (this.broken.has(key)) { if (all) { await this.removeTwo(this.file(key)); delete idx.shards[key]; this.broken.delete(key); } continue; }
          const list = this.shards.get(key) || [];
          const keep = list.filter((e) => (e.at == null ? !all : e.at >= before));
          removed += list.length - keep.length;
          if (keep.length === list.length) continue;
          if (!keep.length) { await this.removeTwo(this.file(key)); delete idx.shards[key]; this.shards.delete(key); continue; }
          const seqv = (idx.shards[key]?.seq || 0) + 1;
          await this.writeTwo(this.file(key), { v: 1, _seq: seqv, entries: keep });
          const ats = keep.map((x) => x.at).filter((x) => x != null);
          idx.shards[key] = { n: keep.length, seq: seqv, minAt: ats.length ? Math.min(...ats) : null, maxAt: ats.length ? Math.max(...ats) : null };
          this.shards.set(key, keep);
        }
        const pend = this.pending.length;
        this.pending = this.pending.filter((e) => (e.at == null ? !all : e.at >= before));
        removed += pend - this.pending.length;
        idx.clearedBefore = Math.max(idx.clearedBefore ?? 0, before);
        if (all) idx.clearedUnknown = true;
        idx._seq = (idx._seq || 0) + 1;
        await this.ensureDir();
        await this.writeTwo(`${this.dir}/index.json`, idx);
        this.index = idx;
        this.changed();
        return removed;
      });
      this.chain = run.then(() => undefined, () => undefined);
      return run;
    }

    /** A note was renamed (or a folder moved): links of the history follow it without rewriting the shards. */
    rename(oldPath, newPath, newName) {
      this.index.renames.push({ from: oldPath, to: newPath, name: newName || null });
      if (this.index.renames.length > 2000) this.index.renames.splice(0, this.index.renames.length - 2000);
      this.index._seq = (this.index._seq || 0) + 1;
      const idx = JSON.parse(JSON.stringify(this.index));
      const run = this.chain.then(async () => { await this.ensureDir(); await this.writeTwo(`${this.dir}/index.json`, idx); });
      this.chain = run.then(() => undefined, (e) => { this.lastError = String(e?.message || e); });
      return run.catch(() => {});
    }
    /** The current path and name of the note an entry links to. */
    resolve(e) {
      let path = e.notePath, name = e.noteName;
      if (!path) return { path: null, name };
      for (const r of this.index.renames) {
        if (path === r.from) { path = r.to; if (r.name) name = r.name; }
        else if (path.startsWith(r.from + "/")) path = r.to + path.slice(r.from.length);
      }
      return { path, name };
    }
  }

  /** Filters + pages over a list (newest first). text matches enemy name or note name; from/to are local days (YYYY-MM-DD). */
  function query(list, q = {}, enemyName = (t) => t) {
    const text = (q.text || "").trim().toLowerCase();
    const out = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (q.mode && e.mode !== q.mode) continue;
      if (q.from || q.to) {
        const d = dayKey(e.at);
        if (!d) continue;
        if (q.from && d < q.from) continue;
        if (q.to && d > q.to) continue;
      }
      if (text && !(String(enemyName(e.type)).toLowerCase().includes(text) || String(e.type).toLowerCase().includes(text) || (e.noteName || "").toLowerCase().includes(text))) continue;
      out.push(e);
    }
    const size = q.size || 100, page = Math.max(0, q.page || 0);
    return { total: out.length, pages: Math.max(1, Math.ceil(out.length / size)), items: out.slice(page * size, page * size + size) };
  }
  /** Groups entries (newest first) by local calendar day; entries without a reliable time go to one "unknown" group last. */
  function groupByDay(items) {
    const groups = [];
    let cur = null;
    const unknown = [];
    for (const e of items) {
      const d = dayKey(e.at);
      if (!d) { unknown.push(e); continue; }
      if (!cur || cur.day !== d) { cur = { day: d, items: [] }; groups.push(cur); }
      cur.items.push(e);
    }
    if (unknown.length) groups.push({ day: null, items: unknown });
    return groups;
  }
  /** CSV cell: a text that a spreadsheet would run as a formula (=, +, -, @, tab, CR first) gets a leading apostrophe. */
  function csvCell(v) {
    let s = v == null ? "" : String(v);
    if (typeof v !== "number" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCSV(list, enemyName = (t) => t) {
    const esc = csvCell;
    const rows = [["date_utc", "local_day", "run_time_s", "enemy", "note", "mode", "player"].join(",")];
    for (const e of list) rows.push([e.at != null ? new Date(e.at).toISOString() : "", dayKey(e.at) || "", e.time ?? "", enemyName(e.type), e.noteName || "", e.mode || "", e.player || ""].map(esc).join(","));
    return rows.join("\n") + "\n";
  }
  // ---------- Export (IV-A.6) ----------
  /**
   * Checks and normalises the export folder (vault-relative). "" = the default `<pluginDir>/exports`.
   * Refused: absolute paths, "..", control characters, the plugin folder itself and its other subfolders (saves,
   * kill archive), and anything else inside the config folder. Returns { ok, path } or { ok: false, error }.
   */
  function exportFolder(input, ctx) {
    const def = ctx.pluginDir.replace(/\/+$/, "") + "/exports";
    let s = typeof input === "string" ? input.trim() : "";
    if (!s) return { ok: true, path: def, isDefault: true };
    if (/[\u0000-\u001f]/.test(s)) return { ok: false, error: "control" };
    s = s.replace(/\\/g, "/");
    if (/^\//.test(s) || /^[A-Za-z]:/.test(s) || /^~/.test(s)) return { ok: false, error: "absolute" };
    const parts = s.split("/").filter((p) => p && p !== ".");
    if (parts.some((p) => p === "..")) return { ok: false, error: "traversal" };
    if (!parts.length) return { ok: true, path: def, isDefault: true };
    const path = parts.join("/");
    const cfg = ctx.configDir.replace(/\/+$/, "");
    const plug = ctx.pluginDir.replace(/\/+$/, "");
    if (path === def || path.startsWith(def + "/")) return { ok: true, path, isDefault: path === def };
    if (path === plug || path.startsWith(plug + "/")) return { ok: false, error: "plugin" };
    if (path === cfg || path.startsWith(cfg + "/")) return { ok: false, error: "config" };
    return { ok: true, path, isDefault: false };
  }
  /** File name for an export made at `at`: `HELLVAULT kill log 2026-12-23 14-05-09.csv` (local time). */
  function exportBaseName(at = Date.now()) {
    const d = new Date(at); const p = (n) => String(n).padStart(2, "0");
    return `HELLVAULT kill log ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
  }
  /**
   * Writes an export without ever overwriting: creates the folder chain, picks a free name (" (2)", " (3)"…), writes,
   * then reads the file back. Resolves with the path only after the read-back matched; throws otherwise.
   */
  async function writeExport(adapter, folder, base, ext, text) {
    let cur = "";
    for (const part of folder.split("/")) {
      cur = cur ? cur + "/" + part : part;
      if (!(await adapter.exists(cur))) await adapter.mkdir(cur);
    }
    let path = `${folder}/${base}.${ext}`;
    for (let i = 2; await adapter.exists(path); i++) {
      if (i > 999) throw new Error("no free file name");
      path = `${folder}/${base} (${i}).${ext}`;
    }
    await adapter.write(path, text);
    const back = await adapter.read(path);
    if (back !== text) throw new Error("the written file could not be verified");
    return path;
  }
  function exportText(format, rows, enemyName = (t) => t) {
    if (format === "csv") return toCSV(rows, enemyName);
    return JSON.stringify(rows.map((e) => ({ at: e.at != null ? new Date(e.at).toISOString() : null, runTimeS: e.time, enemy: enemyName(e.type), type: e.type, note: e.noteName, path: e.notePath, mode: e.mode, player: e.player })), null, 1);
  }
  /**
   * Converts an absolute path picked in a desktop system dialog to a vault-relative path.
   * Refuses any path outside the vault root so write boundaries are never expanded.
   */
  function vaultSubpath(basePath, pickedPath) {
    if (typeof basePath !== "string" || typeof pickedPath !== "string") return { ok: false, error: "outside" };
    const norm = (x) => x.replace(/\\/g, "/").replace(/\/+$/, "");
    const base = norm(basePath), picked = norm(pickedPath);
    if (!base || !picked) return { ok: false, error: "outside" };
    // Case-insensitive prefix check on Windows drive paths (C:/...)
    const win = /^[A-Za-z]:\//.test(base);
    const bCmp = win ? base.toLowerCase() : base;
    const pCmp = win ? picked.toLowerCase() : picked;
    if (pCmp === bCmp) return { ok: true, path: "" };
    if (!pCmp.startsWith(bCmp + "/")) return { ok: false, error: "outside" };
    return { ok: true, path: picked.slice(base.length + 1) };
  }
  /** Lists valid in-vault folders from app.vault.getAllLoadedFiles(), excluding configDir and plugin folders. */
  function listVaultFolders(files, opts) {
    const out = [];
    const seen = new Set();
    for (const f of Array.isArray(files) ? files : []) {
      if (!f || !Array.isArray(f.children) || typeof f.path !== "string") continue;
      const p = f.path.replace(/^\/+|\/+$/g, "");
      if (!p || seen.has(p)) continue;
      const chk = exportFolder(p, opts);
      if (chk.ok) { seen.add(p); out.push(chk.path); }
    }
    out.sort((a, b) => a.localeCompare(b));
    return out;
  }
  return { KillArchive, query, groupByDay, dayKey, toCSV, csvCell, clean, legacyId, SHARD_MAX, validAt, exportFolder, exportBaseName, writeExport, exportText, vaultSubpath, listVaultFolders };
})();
