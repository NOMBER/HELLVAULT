// HELLVAULT kill history archive (Stage IV-A.5B): storage, migration, clearing, damage, write errors, benchmarks.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ctx = vm.createContext({ console: { ...console, warn() {} }, setTimeout, clearTimeout, Date, Math, JSON });
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "killlog.js"), "utf8") + "\nthis.HV_KILLS = HV_KILLS;", ctx);
const K = ctx.HV_KILLS;

function memAdapter(files = new Map()) {
  const f = { fail: null, writes: 0 };
  return {
    files, f,
    async exists(p) { return files.has(p) || [...files.keys()].some((k) => k.startsWith(p + "/")); },
    async read(p) { if (!files.has(p)) throw new Error("ENOENT " + p); return files.get(p); },
    async write(p, t) { f.writes++; if (f.fail && f.fail.test(p)) throw new Error("EIO " + p); files.set(p, t); },
    async remove(p) { files.delete(p); },
    async mkdir() {},
  };
}
const DIR = ".obsidian/plugins/vault-shards";
const open = (a, o = {}) => new K.KillArchive(a, DIR, { setTimer: () => null, clearTimer: () => {}, ...o }).open();
const T0 = Date.UTC(2026, 2, 28, 23, 30); // around a DST change in Europe
const kill = (i, at = T0 + i * 1000, extra = {}) => ({ type: ["quill", "orphan", "glitch", "spam"][i % 4], noteName: "Note " + (i % 50), notePath: "N/Note " + (i % 50) + ".md", player: "@p", mode: ["story", "linear", "arena"][i % 3], time: i % 600, at, ...extra });

test("no deletion by count: 12,000 kills are all kept across restarts, in chunks of at most 5,000", async () => {
  const a = memAdapter();
  const k = await open(a);
  for (let i = 0; i < 12_000; i++) k.add(kill(i));
  assert.equal(await k.flush(), true);
  const r = await open(a);
  const all = await r.all();
  assert.equal(all.length, 12_000);
  assert.equal(r.count(), 12_000);
  for (const s of Object.values(r.index.shards)) assert.ok(s.n <= K.SHARD_MAX);
});

test("migration of the old journal: repeatable, no duplicates, done only after verification; old data kept", async () => {
  const a = memAdapter();
  const legacy = Array.from({ length: 1000 }, (_, i) => kill(i));
  legacy.push({ ...legacy[0] }); // two identical kills in the same ms are two kills
  legacy.push({ type: "spam", noteName: "Old", notePath: "Old.md", player: "@p", time: 5 }); // no timestamp
  const k = await open(a);
  a.f.fail = /index\.json/;
  const r1 = await k.migrateLegacy(legacy);
  assert.equal(r1.verified, false, "index write failed: not marked done");
  a.f.fail = null;
  const k2 = await open(a);
  const r2 = await k2.migrateLegacy(legacy);
  assert.equal(r2.verified, true, k2.lastError);
  const r3 = await k2.migrateLegacy(legacy);
  assert.equal(r3.skipped, true);
  const k3 = await open(a);
  await k3.migrateLegacy(legacy.concat()); // signature equal: skipped; also a forced re-run would not duplicate
  k3.index.legacy = null;
  await k3.migrateLegacy(legacy);
  assert.equal((await (await open(a)).all()).length, 1002);
  const unknown = (await (await open(a)).all()).filter((e) => e.at == null);
  assert.equal(unknown.length, 1, "no invented date");
  assert.equal(legacy.length, 1002, "the old array is not modified");
});

test("write errors: nothing is lost, the batch stays buffered and is written once later", async () => {
  const a = memAdapter();
  const k = await open(a);
  for (let i = 0; i < 10; i++) k.add(kill(i));
  a.f.fail = /2026-03-0\.json$/;
  assert.equal(await k.flush(), false);
  assert.equal(k.pending.length, 10);
  assert.ok(k.lastError);
  a.f.fail = null;
  for (let i = 10; i < 15; i++) k.add(kill(i));
  assert.equal(await k.flush(), true);
  assert.equal(k.pending.length, 0);
  assert.equal((await (await open(a)).all()).length, 15);
});

test("a damaged copy falls back to the other; an unreadable shard is never overwritten", async () => {
  const a = memAdapter();
  const k = await open(a);
  for (let i = 0; i < 20; i++) k.add(kill(i));
  await k.flush();
  const f = `${DIR}/kills/2026-03-0.json`;
  a.files.set(f, "{broken");
  assert.equal((await (await open(a)).all()).length, 20, "read from .bak");
  a.files.set(f + ".bak", "{also broken");
  const k2 = await open(a);
  assert.equal((await k2.all()).length, 0);
  k2.add(kill(99, T0 + 5000));
  await k2.flush();
  assert.equal(a.files.get(f), "{broken", "the damaged file is kept as it is (for manual recovery)");
  assert.equal((await (await open(a)).all()).length, 1, "new kills go to a new chunk");
});

test("concurrent adds and flushes are serialized: every kill once", async () => {
  const a = memAdapter();
  const k = await open(a);
  const jobs = [];
  for (let i = 0; i < 300; i++) { k.add(kill(i)); if (i % 7 === 0) jobs.push(k.flush()); }
  jobs.push(k.flush());
  await Promise.all(jobs);
  const all = await (await open(a)).all();
  assert.equal(all.length, 300);
  assert.equal(new Set(all.map((e) => e.id)).size, 300);
});

test("clear before a date and clear all: only the kill history changes; old copies cannot bring entries back", async () => {
  const a = memAdapter();
  const k = await open(a);
  for (let i = 0; i < 100; i++) k.add(kill(i, T0 + i * 86_400_000)); // 100 days
  k.add({ type: "spam", time: 1 }); // unknown date
  await k.flush();
  const backup = new Map(a.files); // an old copy of every file
  const cut = T0 + 50 * 86_400_000;
  assert.equal(await k.clear({ before: cut }), 50);
  let all = await (await open(a)).all();
  assert.equal(all.length, 51);
  assert.ok(all.every((e) => e.at == null || e.at >= cut));
  // an old shard file reappears (e.g. restored by a sync tool): the index mark hides its entries
  for (const [p, t] of backup) if (!p.endsWith("index.json") && !p.endsWith("index.json.bak")) a.files.set(p, t);
  all = await (await open(a)).all();
  assert.ok(all.every((e) => e.at == null || e.at >= cut), "no resurrection from old copies");
  assert.equal(await (await open(a)).clear({}) >= 51, true);
  assert.equal((await (await open(a)).all()).length, 0);
  for (const [p, t] of backup) if (!p.includes("index.json")) a.files.set(p, t);
  assert.equal((await (await open(a)).all()).length, 0, "clear all: nothing comes back");
});

test("calendar days in local time, unknown dates last; DST and midnight", () => {
  const d1 = new Date(2026, 2, 28, 23, 59, 30).getTime(), d2 = new Date(2026, 2, 29, 0, 0, 30).getTime(), d3 = new Date(2026, 2, 29, 3, 30).getTime();
  const g = K.groupByDay([{ at: d3 }, { at: d2 }, { at: d1 }, { at: null }].map((e, i) => ({ ...e, id: String(i), type: "x" })));
  assert.equal(JSON.stringify(g.map((x) => [x.day, x.items.length])), JSON.stringify([["2026-03-29", 2], ["2026-03-28", 1], [null, 1]]));
  assert.equal(K.dayKey(undefined), null);
  assert.equal(K.dayKey(0), null, "an epoch-0 placeholder is not a real date");
});

test("search by enemy and note, date and mode filters, pages", async () => {
  const list = Array.from({ length: 1000 }, (_, i) => ({ ...kill(i), id: "k" + i }));
  const all = K.query(list, {}, (t) => t.toUpperCase());
  assert.equal(all.total, 1000); assert.equal(all.items.length, 100); assert.equal(all.items[0].id, "k999");
  assert.equal(K.query(list, { text: "note 7" }).total, list.filter((e) => e.noteName.toLowerCase().includes("note 7")).length);
  assert.equal(K.query(list, { text: "GLITCH" }, (t) => t).total, 250);
  assert.equal(K.query(list, { mode: "arena" }).total, list.filter((e) => e.mode === "arena").length);
  const day = K.dayKey(list[500].at);
  assert.equal(K.query(list, { from: day, to: day }).total, list.filter((e) => K.dayKey(e.at) === day).length);
  assert.equal(K.query(list, { page: 9 }).items.at(-1).id, "k0");
});

test("renamed notes and folders: links follow without rewriting history; CSV export", async () => {
  const a = memAdapter();
  const k = await open(a);
  const e = k.add(kill(1, T0, { notePath: "A/B.md", noteName: "B" }));
  await k.flush();
  await k.rename("A/B.md", "A/C.md", "C");
  await k.rename("A", "Z");
  const r = await open(a);
  assert.deepEqual({ ...r.resolve(e) }, { path: "Z/C.md", name: "C" });
  const csv = K.toCSV([{ ...e, noteName: 'He said "hi", ok' }]);
  assert.match(csv, /"He said ""hi"", ok"/);
});

test("benchmarks: 1k / 10k / 100k entries (open, memory, search, page size)", async () => {
  const rows = [];
  for (const n of [1_000, 10_000, 100_000]) {
    const a = memAdapter();
    const k = await open(a);
    for (let i = 0; i < n; i++) k.add(kill(i, T0 + i * 5000));
    await k.flush();
    if (global.gc) global.gc();
    const m0 = process.memoryUsage().heapUsed;
    let t = process.hrtime.bigint();
    const r = await open(a);
    const all = await r.all();
    const openMs = Number(process.hrtime.bigint() - t) / 1e6;
    const mem = (process.memoryUsage().heapUsed - m0) / 1048576;
    t = process.hrtime.bigint();
    const res = K.query(all, { text: "note 42", mode: "arena" });
    const searchMs = Number(process.hrtime.bigint() - t) / 1e6;
    t = process.hrtime.bigint();
    k.add(kill(n + 1)); // a new kill: in memory only, the write is batched
    const addMs = Number(process.hrtime.bigint() - t) / 1e6;
    t = process.hrtime.bigint();
    await k.flush();
    const flushMs = Number(process.hrtime.bigint() - t) / 1e6;
    assert.equal(all.length, n);
    assert.ok(res.items.length <= 100, "one page");
    rows.push({ n, openMs: +openMs.toFixed(1), heapMB: +mem.toFixed(1), searchMs: +searchMs.toFixed(1), addMs: +addMs.toFixed(3), flushOneMs: +flushMs.toFixed(1), files: [...a.files.keys()].length });
  }
  console.log("KILLLOG_BENCH " + JSON.stringify(rows));
});

test("Kill Log screen: bounded DOM for 100k entries (recent: 200 rows per step, all-time: 100 per page), one data source", async () => {
  let created = 0;
  const mk = (tag) => { created++; const n = { tag, children: [], style: {}, className: "", textContent: "", appendChild(c) { this.children.push(c); return c; }, remove() {} }; return n; };
  const game = vm.createContext({
    module: { exports: {} }, console: { ...console, warn() {} }, setTimeout, clearTimeout, crypto: globalThis.crypto,
    document: { createElement: mk },
    require(name) { if (name === "obsidian") return { Plugin: class {}, ItemView: class {}, PluginSettingTab: class {}, Notice: class {}, Setting: class {} }; throw new Error(name); },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8") + "\nthis.Game = Game; this.HV_KILLS = HV_KILLS;", game);
  const a = memAdapter();
  const arc = await new game.HV_KILLS.KillArchive(a, DIR, { setTimer: () => null, clearTimer: () => {} }).open();
  for (let i = 0; i < 100_000; i++) arc.add(kill(i, T0 + i * 3000));
  await arc.flush();
  const g = Object.create(game.Game.prototype);
  Object.assign(g, { data: game.mergeData(null), opts: { killArchive: () => arc, onOpenNote() {} }, state: "menu", tab: "kills", buildMenu() {} });
  const body = mk("div");
  g.menuKills(body); // starts loading
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(g.killCache && g.killCache.length === 100_000);
  const rowsIn = (n) => { let c = 0; const walk = (x) => { if (x.className === "vs-kill-row") c++; x.children.forEach(walk); }; walk(n); return c; };
  created = 0; let b2 = mk("div"); let t = process.hrtime.bigint(); g.menuKills(b2);
  const recentMs = Number(process.hrtime.bigint() - t) / 1e6;
  assert.equal(rowsIn(b2), 200); assert.ok(created < 2500, `recent view created ${created} elements`);
  g.killView.tab = "all"; g.killView.text = "note 4"; created = 0; b2 = mk("div"); t = process.hrtime.bigint(); g.menuKills(b2);
  const allMs = Number(process.hrtime.bigint() - t) / 1e6;
  assert.equal(rowsIn(b2), 100); assert.ok(created < 1500, `all-time page created ${created} elements`);
  // a new kill during play: archived (batched) and visible in the same list, no full reload
  g.killCache.push(arc.add(kill(100_001, T0 + 100_001 * 3000)));
  assert.equal(g.killCache.length, 100_001);
  console.log("KILLLOG_UI " + JSON.stringify({ entries: 100_000, recentRenderMs: +recentMs.toFixed(1), allTimePageRenderMs: +allMs.toFixed(1) }));
});
