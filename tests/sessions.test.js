// HELLVAULT run sessions for OBSIGAMA: run identity, victory / defeat / abandoned, crash safety (fault injection),
// and ownership of a saved run across account changes. Headless: Node, a fake vault adapter and a fake OBSIGAMA hub.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const context = vm.createContext({
  module: { exports: {} },
  require(name) {
    if (name === "obsidian") return { Plugin: class {}, ItemView: class {}, PluginSettingTab: class {}, Notice: class {}, Setting: class {} };
    throw new Error(`Unexpected dependency: ${name}`);
  },
  console: { ...console, warn() {} }, setTimeout, clearTimeout, crypto: globalThis.crypto,
});
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8"), context);
const H = () => context.HELLVAULT_OBSIGAMA.HellvaultObsigama;
const A = "srv|user-a", B = "srv|user-b";

/** Fake hub with accounts, per-account links and a server that deduplicates by (user, idem) like ingest_log. */
function fakeHub() {
  const st = { enabled: true, configured: true, signedIn: true, userId: "user-a", username: "alice", accountKey: A };
  const links = new Set();
  const listeners = new Set();
  const server = { seen: new Set(), sessions: [], stats: [], dropAck: false };
  const api = {
    protocol: 1, platformName: "OBSIGAMA", features: ["batched-events"],
    getStatus: () => ({ ...st }),
    onStatusChange: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    isLinked: (g) => links.has(st.accountKey + "|" + g),
    async requestLink(req) { links.add(st.accountKey + "|" + req.gameId); return { ok: true, userId: st.userId }; },
    async submit(req) {
      if (!st.signedIn) return { ok: false, error: "signed-out" };
      const results = [];
      for (const e of req.events) {
        const k = st.accountKey + "|" + e.idem;
        if (server.seen.has(k)) { results.push({ idem: e.idem, status: "duplicate" }); continue; }
        server.seen.add(k);
        if (e.type === "session") server.sessions.push({ acct: st.accountKey, ms: e.payload.durationMs, idem: e.idem, count: 1 });
        if (e.type === "sessions") server.sessions.push({ acct: st.accountKey, ms: e.payload.durationMs, idem: e.idem, count: e.payload.count });
        if (e.type === "stat") server.stats.push({ acct: st.accountKey, id: e.payload.id, value: e.payload.value });
        results.push({ idem: e.idem, status: "accepted" });
      }
      if (server.dropAck) return { ok: false, error: "network", message: "connection lost after the server applied the batch" };
      return { ok: true, results, unlocked: [], badges: [], stats: {} };
    },
    openHub() {},
  };
  const as = (key) => {
    if (key == null) Object.assign(st, { signedIn: false, userId: null, username: null, accountKey: null });
    else Object.assign(st, { signedIn: true, userId: key.split("|")[1], username: key === A ? "alice" : "bob", accountKey: key });
    listeners.forEach((cb) => cb());
  };
  return { api, st, links, server, as };
}

/** Vault adapter with fault injection: `fail` makes writes to matching files throw; `freeze` drops them silently. */
function fakeVault(files = new Map()) {
  const faults = { fail: null, freeze: null };
  const adapter = {
    async exists(n) { return files.has(n); },
    async read(n) { return files.get(n); },
    async write(n, t) {
      if (faults.fail && faults.fail.test(n)) throw new Error("disk write failed: " + n);
      if (faults.freeze && faults.freeze.test(n)) return; // the app was killed: this write never reached the disk
      files.set(n, t);
    },
  };
  return { files, faults, adapter };
}
/** The app is killed at a write: `before` drops the matching write and everything after it, `after` keeps the matching
 * write and drops everything after it (all files: a killed app writes nothing more). */
function crashAt(v, match, mode = "after") {
  const orig = v.adapter.write; let dead = false;
  v.adapter.write = async (n, t) => {
    if (dead) return;
    if (match(n, t)) { dead = true; if (mode === "before") return; }
    return orig(n, t);
  };
}
const isRuns = (n) => /obsigama-runs\.json(\.bak)?$/.test(n);
const isSync = (n) => /obsigama-sync\.json(\.bak)?$/.test(n);
const pluginFor = (v, hub) => ({ app: { vault: { adapter: v.adapter, configDir: ".obsidian" }, plugins: { getPlugin: (id) => (id === "obsigama" && hub ? { api: hub.api } : null) } }, manifest: { id: "vault-shards" }, register() {} });
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const data = () => context.mergeData(null);
const q = (b) => b.client.state.queue; // test-only view of the SDK queue
const sessions = (b) => q(b).filter((e) => e.type === "session").map((e) => e.payload.durationMs);
const S = (b) => JSON.stringify(sessions(b));
const saved = (runId, mode, time, extra = {}) => ({ runId, mode, time, kills: 0, ...extra });
async function boot(v, hub, d = data()) { const b = await H().init(pluginFor(v, hub), d); return b; }
/** a restart: a new instance on a copy of the files as they are on disk now */
async function restart(v, hub, d) { const v2 = fakeVault(new Map(v.files)); return { v: v2, b: await boot(v2, hub, d) }; }

// ---------- Run identity ----------

test("new runs get a random run id; old saves get one by an additive migration that keeps everything else", () => {
  const fake = { world: { start: { x: 1, y: 2, a: 0 } }, data: { settings: { difficulty: "normal" } }, mode: "linear" };
  const r1 = context.Game.prototype.freshRun.call(fake);
  const r2 = context.Game.prototype.freshRun.call(fake);
  assert.equal(typeof r1.runId, "string");
  assert.notEqual(r1.runId, r2.runId, "a new run never reuses an id");
  const old = { runs: { story: { mode: "story", time: 40, kills: 3, shards: [1], taken: [] }, linear: { mode: "linear", time: 5, runId: "keep-me" }, arena: null }, lastMode: "story" };
  const d = context.mergeData(JSON.parse(JSON.stringify(old)));
  assert.equal(context.ensureRunIds(d), true);
  assert.equal(typeof d.runs.story.runId, "string");
  assert.equal(d.runs.linear.runId, "keep-me", "an existing id is kept");
  assert.equal(d.runs.story.time, 40); assert.equal(d.runs.story.kills, 3); assert.deepEqual([...d.runs.story.shards], [1]);
  assert.equal(d.run, d.runs.story, "the current run is the same object and has the same id");
  const again = context.mergeData(JSON.parse(JSON.stringify(d)));
  assert.equal(context.ensureRunIds(again), false, "ids survive saving and loading");
  assert.equal(again.runs.story.runId, d.runs.story.runId);
});

test("two independent runs with identical game values are counted independently", async () => {
  const v = fakeVault(); const b = await boot(v, null); const d = data();
  for (const id of ["run-1", "run-2"]) {
    b.viewRun("linear", null, false, id); b.recordActiveTime(75); b.flushActiveTime();
    await b.discardRun(d, "linear", saved(id, "linear", 75, { kills: 3 }));
  }
  for (const id of ["run-3", "run-4"]) {
    b.viewRun("arena", null, false, id); b.recordActiveTime(60);
    await b.endRun(d, "arena", { kills: 5, time: 60, completedWave: 2, runId: id });
  }
  await settle();
  assert.equal(S(b), "[75000,75000,60000,60000]");
  b.client.destroy();
});

test("continuing a saved run (also after a restart) keeps one run; a repeated end or discard adds nothing", async () => {
  const v = fakeVault(); const d = data();
  let b = await boot(v, null, d);
  b.viewRun("story", null, false, "r");
  b.recordActiveTime(40); b.flushActiveTime(); b.flushPartial(d);
  await settle(); b.client.destroy();
  let r = await restart(v, null, d); b = r.b;
  b.viewRun("story", saved("r", "story", 40), true, "r");
  b.viewRun("story", saved("r", "story", 40), false, "r");
  b.viewRun("story", saved("r", "story", 40), false, "r");
  b.recordActiveTime(20);
  assert.equal(await b.endRun(d, "story", { kills: 1, time: 60, runId: "r" }), true);
  assert.equal(await b.endRun(d, "story", { kills: 1, time: 60, runId: "r" }), false);
  assert.equal(await b.discardRun(d, "story", saved("r", "story", 60)), false);
  await settle();
  assert.equal(S(b), "[60000]");
  assert.equal(b.runRecords().r.outcome, "victory");
  b.client.destroy();
  r = await restart(r.v, null, d);
  r.b.viewRun("story", saved("r", "story", 60), false, "r");
  assert.equal(await r.b.endRun(d, "story", { kills: 1, time: 60, runId: "r" }), false, "after a restart the finished run is not counted again");
  await settle(); assert.equal(S(r.b), "[60000]");
  r.b.client.destroy();
});

test("outcomes: victory, defeat, abandoned; a finished run that is replaced or a never-played run adds nothing", async () => {
  const v = fakeVault(); const b = await boot(v, null); const d = data();
  b.viewRun("story", null, false, "s"); b.recordActiveTime(120); await b.endRun(d, "story", { kills: 1, time: 120, runId: "s" });
  b.viewRun("arena", null, false, "a"); b.recordActiveTime(30); await b.endRun(d, "arena", { kills: 1, time: 30, runId: "a" });
  b.viewRun("linear", null, false, "l"); b.recordActiveTime(45); await b.discardRun(d, "linear", saved("l", "linear", 45));
  await b.discardRun(d, "story", saved("s", "story", 150, { won: true }));
  b.viewRun("story", null, false, "z"); await b.discardRun(d, "story", saved("z", "story", 0));
  await settle();
  assert.equal(S(b), "[120000,30000,45000]");
  const rec = b.runRecords();
  assert.deepEqual([rec.s.outcome, rec.a.outcome, rec.l.outcome], ["victory", "defeat", "abandoned"]);
  assert.equal(q(b).filter((e) => e.type === "stat" && e.payload.id === "runs").length, 2, "the local finished-runs stat skips abandoned runs");
  b.client.destroy();
});

// ---------- Crash safety (fault injection) ----------

test("crash before the journal write: nothing was handed over; the saved run is finished again and counted once", async () => {
  const v = fakeVault(); const d = data();
  const b = await boot(v, null, d);
  b.viewRun("arena", null, false, "c0"); b.recordActiveTime(30); b.flushActiveTime(); await settle();
  crashAt(v, (n, t) => isRuns(n) && t.includes('"pending"'), "before");
  await b.endRun(d, "arena", { kills: 1, time: 30, runId: "c0" }); await settle();
  b.client.destroy();
  const r = await restart(v, null, d);
  await r.b.recovery;
  assert.equal(r.b.runRecords().c0.state, "open");
  assert.equal(S(r.b), "[]");
  r.b.viewRun("arena", saved("c0", "arena", 30), false, "c0"); // data.json was not saved either: the run continues
  await r.b.endRun(d, "arena", { kills: 1, time: 30, runId: "c0" }); await settle();
  assert.equal(S(r.b), "[30000]");
  r.b.client.destroy();
});

test("crash after the journal write, before the SDK saved: recovered after restart with the same op id and payload", async () => {
  const v = fakeVault(); const d = data();
  const b = await boot(v, null, d);
  b.viewRun("arena", null, false, "c1"); b.recordActiveTime(30); b.flushActiveTime(); await settle();
  d.progress.stats.kills = 4;
  crashAt(v, (n, t) => isRuns(n) && t.includes('"pending"'), "after");
  await b.endRun(d, "arena", { kills: 4, time: 30, completedWave: 2, runId: "c1" }); await settle();
  b.client.destroy();
  assert.equal(S(b), "[30000]", "in memory only");
  const r = await restart(v, null, data()); // the game state changed meanwhile: the payload must not be recomputed
  await r.b.recovery; await settle();
  const rec = r.b.runRecords().c1;
  assert.equal(rec.state, "final");
  assert.equal(rec.payload.opId, "hv:c1:final");
  assert.equal(S(r.b), "[30000]", "exactly one session after recovery");
  const ev = q(r.b);
  assert.equal(ev.find((e) => e.type === "session").idem, "hv:c1:final#0");
  assert.equal(ev.find((e) => e.type === "session").at, rec.payload.at, "original event time");
  assert.equal(ev.filter((e) => e.type === "stat" && e.payload.id === "kills").reduce((a, e) => a + e.payload.value, 0), 4, "journaled stat delta");
  assert.equal(ev.filter((e) => e.type === "score" && e.payload.lb === "arena_wave")[0].payload.value, 2, "journaled score");
  r.b.client.destroy();
  const r2 = await restart(r.v, null, data()); await r2.b.recovery; await settle();
  assert.equal(S(r2.b), "[30000]", "a further restart adds nothing");
  r2.b.client.destroy();
});

test("crash after the SDK saved, before the journal said final: the repeat is a duplicate, exactly one session", async () => {
  const v = fakeVault(); const d = data();
  const b = await boot(v, null, d);
  b.viewRun("linear", null, false, "c2"); b.recordActiveTime(50); b.flushActiveTime(); await settle();
  d.progress.stats.kills = 3;
  crashAt(v, (n, t) => isSync(n) && t.includes("hv:c2:final"), "after");
  await b.endRun(d, "linear", { kills: 3, time: 50, runId: "c2" }); await settle();
  b.client.destroy();
  const onDisk = [".bak", ""].map((x) => JSON.parse(v.files.get(".obsidian/plugins/vault-shards/obsigama-runs.json" + x))).sort((a, b) => b._seq - a._seq)[0];
  assert.equal(onDisk.runs.c2.state, "pending", "journal still pending on disk");
  const r = await restart(v, null, d);
  await r.b.recovery; await settle();
  assert.equal(r.b.runRecords().c2.state, "final");
  assert.equal(S(r.b), "[50000]");
  assert.equal(r.b.client.getStats().kills, 3, "stats applied once");
  assert.equal(q(r.b).filter((e) => e.type === "stat" && e.payload.id === "runs").length, 1);
  r.b.client.destroy();
});

test("SDK write error: not final, nothing sent; retried with the same op after the error; also across a restart", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  b.viewRun("story", null, false, "c5"); b.recordActiveTime(20); b.flushActiveTime(); await settle(60);
  v.faults.fail = /obsigama-sync\.json/;
  assert.equal(await b.endRun(d, "story", { kills: 1, time: 20, runId: "c5" }), false, "not reported as done");
  await settle(60);
  assert.equal(b.runRecords().c5.state, "pending");
  assert.equal(b.runRecords().c5.error, "sdk-save-failed");
  assert.equal(hub.server.sessions.length, 0, "nothing sent while the SDK file cannot be written");
  b.flushPartial(d); await settle(60); // retry while the disk still fails
  assert.equal(b.runRecords().c5.state, "pending");
  b.client.destroy();
  // restart while the SDK file is still broken on disk, then the disk works again
  const r = await restart(v, hub, d); await r.b.recovery; await r.b.client.syncNow(); await settle(80);
  assert.equal(r.b.runRecords().c5.state, "final");
  assert.equal(JSON.stringify(hub.server.sessions.map((s) => [s.acct, s.ms, s.idem])), JSON.stringify([[A, 20000, "hv:c5:final#0"]]));
  r.b.client.destroy();
});

test("SDK write error, same process: the retry after the error saves and sends exactly once", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  b.viewRun("story", null, false, "c6"); b.recordActiveTime(20); await settle(60);
  v.faults.fail = /obsigama-sync\.json/;
  await b.endRun(d, "story", { kills: 1, time: 20, runId: "c6" }); await settle();
  v.faults.fail = null;
  b.flushPartial(d); await settle(80); await b.client.syncNow(); await settle(60);
  assert.equal(b.runRecords().c6.state, "final");
  assert.equal(hub.server.sessions.length, 1);
  b.client.destroy();
});

test("the journal cannot be written: nothing is sent, the error is kept, the session is sent once later", async () => {
  const v = fakeVault(); const d = data();
  const b = await boot(v, null, d);
  b.viewRun("story", null, false, "c4"); b.recordActiveTime(20); b.flushActiveTime(); await settle();
  v.faults.fail = /obsigama-runs\.json/;
  assert.equal(await b.endRun(d, "story", { kills: 1, time: 20, runId: "c4" }), false, "not reported as done");
  await settle();
  assert.equal(S(b), "[]");
  assert.match(b.lastRunLogError, /disk write failed/);
  v.faults.fail = null;
  b.flushPartial(d); await settle(80);
  assert.equal(S(b), "[20000]", "retried after the next successful save");
  assert.equal(b.lastRunLogError, null);
  await b.endRun(d, "story", { kills: 1, time: 20, runId: "c4" }); await settle();
  assert.equal(S(b), "[20000]");
  b.client.destroy();
});

test("concurrent finalization of one run (double end, end + recovery): one set of events", async () => {
  const v = fakeVault(); const d = data();
  const b = await boot(v, null, d);
  b.viewRun("arena", null, false, "cc"); b.recordActiveTime(12);
  const rs = await Promise.all([
    b.endRun(d, "arena", { kills: 1, time: 12, runId: "cc" }),
    b.endRun(d, "arena", { kills: 1, time: 12, runId: "cc" }),
    b.discardRun(d, "arena", saved("cc", "arena", 12)),
  ]);
  await settle();
  assert.deepEqual(rs.filter(Boolean).length, 1);
  assert.equal(S(b), "[12000]");
  // recovery racing a completion of the same pending record
  b.viewRun("arena", null, false, "cd"); b.recordActiveTime(7);
  crashAt(v, (n, t) => isSync(n) && t.includes("hv:cd:final"), "after");
  await b.endRun(d, "arena", { kills: 1, time: 7, runId: "cd" }); await settle();
  b.client.destroy();
  const r = await restart(v, null, d);
  await Promise.all([r.b.recovery, r.b.recoverPending()]); await settle();
  assert.equal(S(r.b), "[12000,7000]");
  r.b.client.destroy();
});

test("one op id with a different payload (edited journal): refused as a conflict, nothing changes, no second session", async () => {
  const v = fakeVault(); const d = data();
  const b = await boot(v, null, d);
  b.viewRun("linear", null, false, "cf"); b.recordActiveTime(40); await settle();
  crashAt(v, (n, t) => isSync(n) && t.includes("hv:cf:final"), "after");
  await b.endRun(d, "linear", { kills: 1, time: 40, runId: "cf" }); await settle();
  b.client.destroy();
  for (const n of [".obsidian/plugins/vault-shards/obsigama-runs.json", ".obsidian/plugins/vault-shards/obsigama-runs.json.bak"]) {
    const j = JSON.parse(v.files.get(n)); j.runs.cf.payload.durationMs = 99000; v.files.set(n, JSON.stringify(j));
  }
  const r = await restart(v, null, d); await r.b.recovery; await settle();
  assert.equal(r.b.runRecords().cf.state, "pending");
  assert.equal(r.b.runRecords().cf.error, "conflict");
  assert.equal(S(r.b), "[40000]", "the stored operation is unchanged");
  r.b.client.destroy();
});

test("server applied the batch but the answer was lost: the resend uses the same idempotency keys and counts once", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  b.viewRun("arena", null, false, "c3"); b.recordActiveTime(40);
  hub.server.dropAck = true;
  await b.endRun(d, "arena", { kills: 1, time: 40, runId: "c3" }); await settle();
  const idem = q(b).find((e) => e.type === "session").idem;
  b.client.destroy();
  hub.server.dropAck = false;
  const r = await restart(v, hub, d); await r.b.client.syncNow(); await settle(80);
  assert.equal(hub.server.sessions.length, 1, "the server counted the session once");
  assert.equal(hub.server.sessions[0].idem, idem, "the resend carried the original key");
  assert.equal(idem, "hv:c3:final#0", "deterministic key of the run's operation");
  assert.equal(S(r.b), "[]", "acknowledged as duplicate and removed from the queue");
  r.b.client.destroy();
});

// ---------- Ownership of a saved run ----------

async function linkedAs(hub, b, key) { hub.as(key); await settle(); await b.client.syncNow(); await settle(60); }
const accts = (b) => q(b).filter((e) => e.type === "session").map((e) => [e.acct === A ? "A" : e.acct === B ? "B" : null, e.payload.durationMs]);

test("A plays and saves, B signs in and finishes: B's session has only B's time; A's time is not moved", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  b.viewRun("linear", null, false, "o1"); b.recordActiveTime(30); b.flushActiveTime(); b.flushPartial(d); await settle(60);
  await linkedAs(hub, b, B);
  b.viewRun("linear", saved("o1", "linear", 30), false, "o1"); b.recordActiveTime(20);
  hub.server.sessions.length = 0;
  await b.endRun(d, "linear", { kills: 1, time: 50, runId: "o1" }); await settle(80);
  assert.equal(JSON.stringify(hub.server.sessions.map((s) => [s.acct, s.ms])), JSON.stringify([[B, 20000]]));
  const aTime = hub.server.stats.filter((s) => s.id === "playtime_ms" && s.acct === A).reduce((a, s) => a + s.value, 0)
    + q(b).filter((e) => e.type === "stat" && e.payload.id === "playtime_ms" && e.acct === A).reduce((a, e) => a + e.payload.value, 0);
  assert.equal(aTime, 30000, "A's active time stays bound to A (waits in the queue until A is signed in again)");
  assert.equal(hub.server.stats.filter((s) => s.id === "playtime_ms" && s.acct === B).reduce((a, s) => a + s.value, 0), 20000);
  assert.equal(b.runRecords().o1.keptMs, 30000);
  assert.equal(JSON.stringify(b.keptLocalTime()), JSON.stringify({ ["acct:" + A]: 30000 }), "A's 30 s are kept locally for A");
  assert.equal(b.client.getServerStats().playtime_ms ?? 0, 0, "not shown as synced profile statistics");
  // 60 more finished runs: the journal prunes old final entries, the kept record stays
  for (let i = 0; i < 60; i++) { b.viewRun("arena", null, false, "x" + i); b.recordActiveTime(1); await b.endRun(d, "arena", { kills: 0, time: 1, runId: "x" + i }); }
  await settle(80);
  assert.equal(b.runRecords().o1, undefined, "the run entry was pruned");
  assert.equal(b.keptLocalTime()["acct:" + A], 30000);
  b.client.destroy();
  const r = await restart(v, hub, d);
  assert.equal(r.b.keptLocalTime()["acct:" + A], 30000, "durable across a restart");
  assert.equal(hub.server.sessions.filter((s) => s.acct === B).reduce((a, s) => a + s.ms, 0), 20000 + 60000, "B never got A's time");
  r.b.client.destroy();
});

test("A signs out and finishes offline: the session waits unassigned and is sent only after Add to @user", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  b.viewRun("story", null, false, "o2"); b.recordActiveTime(30); b.flushActiveTime(); await settle(60);
  hub.as(null); await settle();
  b.recordActiveTime(20);
  await b.endRun(d, "story", { kills: 1, time: 50, runId: "o2" }); await settle();
  assert.equal(JSON.stringify(accts(b)), JSON.stringify([[null, 20000]]), "only the signed-out time, not bound to any account");
  hub.as(A); await settle(); await b.client.syncNow(); await settle(60);
  assert.equal(hub.server.sessions.length, 0, "not sent automatically after A signs in");
  await b.client.assignUnassigned(); await settle(60);
  assert.equal(JSON.stringify(hub.server.sessions.map((s) => [s.acct, s.ms])), JSON.stringify([[A, 20000]]));
  b.client.destroy();
});

test("a run started with sync off, then the first connection: the session carries the time played while connected", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  b.viewRun("arena", null, false, "o3"); b.recordActiveTime(25); b.flushActiveTime(); await settle();
  await b.client.setConnect(true); await settle(60);
  b.recordActiveTime(15);
  await b.endRun(d, "arena", { kills: 1, time: 40, runId: "o3" }); await settle(60);
  assert.equal(JSON.stringify(hub.server.sessions.map((s) => [s.acct, s.ms])), JSON.stringify([[A, 15000]]));
  b.client.destroy();
});

test("A -> B -> A with a saved run: A's session has A's 50 s, B's 10 s never go to A, B gets no session", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  b.viewRun("story", null, false, "o4"); b.recordActiveTime(30); b.flushActiveTime(); await settle();
  hub.as(B); await settle(); // B signed in, the game is not allowed for B
  b.recordActiveTime(10); b.flushActiveTime(); await settle();
  hub.as(A); await settle();
  b.recordActiveTime(20);
  await b.endRun(d, "story", { kills: 1, time: 60, runId: "o4" }); await settle(80);
  assert.equal(JSON.stringify(hub.server.sessions.map((s) => [s.acct, s.ms])), JSON.stringify([[A, 50000]]));
  assert.equal(hub.server.stats.filter((s) => s.acct === B).length, 0, "nothing reached B");
  assert.equal(q(b).filter((e) => e.acct == null && e.type === "stat" && e.payload.id === "playtime_ms").reduce((a, e) => a + e.payload.value, 0), 10000, "B's 10 s wait unassigned");
  b.client.destroy();
});

test("account switch during active play: unreported time and kills of A are not sent to B", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  b.viewRun("arena", null, false, "o5");
  b.recordActiveTime(10); d.progress.stats.kills = 7; // A is playing, nothing flushed yet
  await linkedAs(hub, b, B); // switch without a pause; B allows the game
  b.recordActiveTime(5); d.progress.stats.kills = 9;
  hub.server.sessions.length = 0; hub.server.stats.length = 0;
  await b.endRun(d, "arena", { kills: 9, time: 15, runId: "o5" }); await settle(80);
  assert.equal(JSON.stringify(hub.server.sessions.map((s) => [s.acct, s.ms])), JSON.stringify([[B, 5000]]));
  assert.equal(hub.server.stats.filter((s) => s.id === "kills").reduce((a, s) => a + s.value, 0), 2, "only B's 2 kills");
  assert.equal(hub.server.stats.filter((s) => s.id === "playtime_ms").reduce((a, s) => a + s.value, 0), 5000);
  b.client.destroy();
});

test("recovery after an account switch keeps the original owner of the pending result", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  b.viewRun("story", null, false, "os"); b.recordActiveTime(30); await settle();
  crashAt(v, (n, t) => isRuns(n) && t.includes('"pending"'), "after");
  hub.st.enabled = false; // the killed app sends nothing either
  await b.endRun(d, "story", { kills: 1, time: 30, runId: "os" }); await settle();
  b.client.destroy();
  hub.st.enabled = true;
  hub.as(B); await settle();
  await hub.api.requestLink({ gameId: "hellvault" }); // B allowed the game too
  const r = await restart(v, hub, d); await r.b.recovery; await r.b.client.syncNow(); await settle(80);
  assert.equal(r.b.runRecords().os.payload.acct, A);
  assert.equal(hub.server.sessions.length, 0, "B gets nothing");
  hub.as(A); await settle(); await r.b.client.syncNow(); await settle(80);
  assert.equal(JSON.stringify(hub.server.sessions.map((s) => [s.acct, s.ms])), JSON.stringify([[A, 30000]]));
  r.b.client.destroy();
});

test("long offline: 600 runs (journal pruning, SDK roll-ups, >500 ops) are counted exactly once each", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  hub.st.enabled = false;
  for (let i = 0; i < 600; i++) { b.viewRun("arena", null, false, "L" + i); b.recordActiveTime(2); await b.endRun(d, "arena", { kills: 0, time: 2, runId: "L" + i }); }
  await settle(80);
  assert.ok(q(b).some((e) => e.type === "sessions"), "rolled up");
  assert.equal(b.client.getOp("hv:L0:final").state, "queued");
  hub.st.enabled = true;
  for (let i = 0; i < 10 && b.client.getStatus().pending; i++) { await b.client.syncNow(); await settle(20); }
  const runs = hub.server.sessions.reduce((a, s) => a + s.count, 0), ms = hub.server.sessions.reduce((a, s) => a + s.ms, 0);
  assert.equal(runs, 600); assert.equal(ms, 1_200_000);
  assert.equal(b.client.getOp("hv:L0:final").state, "acknowledged");
  b.client.destroy();
});

test("old data: an uncertain record of an earlier test build is never sent; a 0.2.0 sync file with a queue syncs once", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const dir = ".obsidian/plugins/vault-shards/";
  v.files.set(dir + "obsigama-runs.json", JSON.stringify({ v: 2, lastLinked: A, runs: { old: { mode: "story", state: "pending", outcome: "victory", op: "hv:old:final", ms: { ["acct:" + A]: 30000 }, durationMs: 30000, at: 1 } } }));
  v.files.set(dir + "obsigama-sync.json", JSON.stringify({ v: 1, connect: true, linkedUserId: A, snapshotFor: A, stats: { runs: 1 }, queue: [{ idem: "0legacykey0001", at: 1, type: "session", acct: A, payload: { durationMs: 11000 } }] }));
  hub.links.add(A + "|hellvault");
  const b = await boot(v, hub, d); await b.recovery; await b.client.syncNow(); await settle(80);
  assert.equal(b.runRecords().old.state, "uncertain");
  assert.equal(JSON.stringify(hub.server.sessions.map((s) => [s.idem, s.ms])), JSON.stringify([["0legacykey0001", 11000]]), "only the old queued session, once");
  b.client.destroy();
  const r = await restart(v, hub, d); await r.b.recovery; await r.b.client.syncNow(); await settle(60);
  assert.equal(hub.server.sessions.length, 1);
  assert.equal(r.b.runRecords().old.state, "uncertain");
  r.b.client.destroy();
});

test("game hooks pass the stable run id", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "hellvault.js"), "utf8");
  assert.match(src, /runId: newRunId\(\),/);
  assert.match(src, /onRunEnd\?\.\("arena", \{[^}]*runId: r\.runId \}\)/);
  assert.match(src, /onRunEnd\?\.\("linear", \{[^}]*runId: this\.run\.runId \}\)/);
  assert.match(src, /onRunEnd\?\.\("story", \{[^}]*runId: this\.run\.runId \}\)/);
  assert.match(src, /if \(ensureRunIds\(this\.data\)\) this\.requestSave\(\);/);
});

test("C1: journal write fails, A -> B, the journal recovers: the frozen result keeps owner A, op id, time and stats", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  b.viewRun("story", null, false, "c1x"); b.recordActiveTime(30); b.flushActiveTime(); await settle();
  d.progress.stats.kills = (d.progress.stats.kills || 0) + 4;
  v.faults.fail = /obsigama-runs\.json/;
  assert.equal(await b.endRun(d, "story", { kills: 4, time: 30, runId: "c1x" }), false);
  await settle();
  const frozen = JSON.parse(JSON.stringify(b.runRecords().c1x.payload));
  assert.equal(frozen.acct, A);
  assert.equal(hub.server.sessions.length, 0, "nothing sent before the journal is on disk");
  assert.equal(S(b), "[]", "nothing handed to the SDK either");
  assert.equal(b.runRecords().c1x.error, "journal-save-failed");
  // B signs in and plays; global statistics change between the attempts; the journal keeps failing for a while
  hub.as(B); await settle(); await hub.api.requestLink({ gameId: "hellvault" });
  d.progress.stats.kills += 50;
  for (let i = 0; i < 3; i++) { b.flushPartial(d); await settle(30); }
  await b.endRun(d, "story", { kills: 9, time: 99, runId: "c1x" }); await settle(); // a second finalization: refused
  assert.equal(hub.server.sessions.length, 0);
  v.faults.fail = null;
  b.flushPartial(d); await settle(100);
  const p = b.runRecords().c1x.payload;
  assert.equal(JSON.stringify(p), JSON.stringify(frozen), "the same payload: owner, op id, time, stats unchanged");
  assert.equal(b.runRecords().c1x.state, "final");
  await b.client.syncNow(); await settle(80);
  assert.equal(hub.server.sessions.filter((s) => s.acct === B).length, 0, "B never gets A's result");
  hub.as(A); await settle(); await b.client.syncNow(); await settle(80);
  assert.equal(JSON.stringify(hub.server.sessions.map((s) => [s.acct, s.ms, s.idem])), JSON.stringify([[A, 30000, "hv:c1x:final#0"]]));
  const killsA = hub.server.stats.filter((s) => s.acct === A && s.id === "kills").reduce((a, s) => a + s.value, 0);
  assert.equal(killsA, 4, "A gets the 4 kills of the run, not B's 50");
  b.client.destroy();
});

test("C1: the journal fails, the app closes before any retry: nothing was sent, the saved run is finished again once", async () => {
  const v = fakeVault(); const d = data();
  const b = await boot(v, null, d);
  b.viewRun("linear", null, false, "c1y"); b.recordActiveTime(15); b.flushActiveTime(); await settle();
  v.faults.fail = /obsigama-runs\.json/;
  await b.endRun(d, "linear", { kills: 1, time: 15, runId: "c1y" }); await settle();
  assert.equal(S(b), "[]");
  b.client.destroy();
  v.faults.fail = null;
  const r = await restart(v, null, d); await r.b.recovery;
  assert.equal(S(r.b), "[]", "no payload on disk: nothing recovered, nothing invented");
  r.b.viewRun("linear", saved("c1y", "linear", 15), false, "c1y");
  await r.b.endRun(d, "linear", { kills: 1, time: 15, runId: "c1y" }); await settle();
  assert.equal(sessions(r.b).length, 1);
  r.b.client.destroy();
});

test("C2: records, zones, items, lore pages and flags A reached on this device never go to B with B's runs", async () => {
  const hub = fakeHub(); const v = fakeVault(); const d = data();
  const b = await boot(v, hub, d);
  await b.client.setConnect(true); await settle();
  // A plays: boss, shotgun, 5 zones, 6 lore pages, arena wave 10
  b.viewRun("arena", null, false, "a1"); b.recordActiveTime(10);
  Object.assign(d.progress.stats, { kills: 7, k_boss: 1, got_shotgun: 1, max_zones: 5, max_shards: 3 });
  d.progress.lore.push("d1", "d2", "d3", "d4", "d5", "d6");
  d.records.push({ wave: 10, kills: 7, time: 10 });
  await b.endRun(d, "arena", { kills: 7, time: 10, completedWave: 10, runId: "a1" }); await settle(80);
  const of = (acct, id) => hub.server.stats.filter((s) => s.acct === acct && s.id === id).map((s) => s.value);
  assert.deepEqual([...of(A, "k_boss"), ...of(A, "max_zones"), ...of(A, "lore_pages"), ...of(A, "best_arena_wave")], [1, 5, 6, 10]);
  // B signs in, allows the game and plays a short run (2 kills) plus an unfinished one
  hub.as(B); await settle(); await hub.api.requestLink({ gameId: "hellvault" });
  b.viewRun("linear", null, false, "b1"); b.recordActiveTime(5);
  d.progress.stats.kills += 2; d.progress.stats.linear_wins = 1;
  await b.endRun(d, "linear", { kills: 2, time: 5, runId: "b1" }); await settle(80);
  b.viewRun("story", null, false, "b2"); b.recordActiveTime(3); d.progress.stats.kills += 1;
  b.flushPartial(d); await b.client.syncNow(); await settle(80);
  const bIds = [...new Set(hub.server.stats.filter((s) => s.acct === B).map((s) => s.id))].sort();
  for (const id of ["k_boss", "got_shotgun", "max_zones", "max_shards", "lore_pages", "best_arena_wave"]) assert.ok(!bIds.includes(id), `B got A's ${id}`);
  assert.equal(of(B, "kills").reduce((a, x) => a + x, 0), 3, "only the 3 kills B made");
  // B reaching a record itself is sent to B
  b.viewRun("arena", null, false, "b3"); b.recordActiveTime(4);
  d.records.push({ wave: 12, kills: 3, time: 4 }); d.progress.stats.kills += 3;
  await b.endRun(d, "arena", { kills: 3, time: 4, completedWave: 12, runId: "b3" }); await settle(80);
  assert.deepEqual(of(B, "best_arena_wave"), [12]);
  b.client.destroy();
});
