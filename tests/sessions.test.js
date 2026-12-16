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
        if (e.type === "session") server.sessions.push({ acct: st.accountKey, ms: e.payload.durationMs, idem: e.idem });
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

test("crash after the write-ahead record, before the SDK saved the session: not sent twice, the run stays marked", async () => {
  const v = fakeVault(); const d = data();
  const b = await boot(v, null, d);
  b.viewRun("arena", null, false, "c1"); b.recordActiveTime(30); b.flushActiveTime(); await settle();
  v.faults.freeze = /obsigama-sync\.json/; // the SDK file never reaches the disk again (app killed)
  await b.endRun(d, "arena", { kills: 1, time: 30, runId: "c1" });
  await settle(); b.client.destroy();
  const r = await restart(v, null, d);
  assert.equal(r.b.runRecords().c1.state, "final", "the record says final, the SDK file lost the session");
  assert.equal(S(r.b), "[]", "a lost session is not invented after the restart");
  r.b.client.destroy();
});

test("crash after the SDK saved the session, before the record said final: exactly one session", async () => {
  const v = fakeVault(); const d = data();
  const b = await boot(v, null, d);
  b.viewRun("linear", null, false, "c2"); b.recordActiveTime(50); b.flushActiveTime(); await settle();
  const orig = v.adapter.write; let runsWrites = 0;
  v.adapter.write = async (n, t) => { if (/obsigama-runs\.json(\.bak)?$/.test(n) && ++runsWrites > 2) return; return orig(n, t); }; // the "final" write is lost
  await b.endRun(d, "linear", { kills: 1, time: 50, runId: "c2" });
  await settle(); b.client.destroy();
  const r = await restart(v, null, d);
  assert.equal(r.b.runRecords().c2.state, "uncertain");
  assert.equal(S(r.b), "[50000]", "the SDK queue has the session once");
  // the game state was older than the finalization (data.json not saved): the player wins the same run again
  r.b.viewRun("linear", saved("c2", "linear", 50), false, "c2");
  assert.equal(await r.b.endRun(d, "linear", { kills: 1, time: 50, runId: "c2" }), false);
  await settle(); assert.equal(S(r.b), "[50000]", "no second session");
  r.b.client.destroy();
});

test("the write-ahead record cannot be written: nothing is sent, the error is kept, the session is sent once later", async () => {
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
  b.client.destroy();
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

test("game hooks pass the stable run id", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "hellvault.js"), "utf8");
  assert.match(src, /runId: newRunId\(\),/);
  assert.match(src, /onRunEnd\?\.\("arena", \{[^}]*runId: r\.runId \}\)/);
  assert.match(src, /onRunEnd\?\.\("linear", \{[^}]*runId: this\.run\.runId \}\)/);
  assert.match(src, /onRunEnd\?\.\("story", \{[^}]*runId: this\.run\.runId \}\)/);
  assert.match(src, /if \(ensureRunIds\(this\.data\)\) this\.requestSave\(\);/);
});
