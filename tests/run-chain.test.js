// IV-A.6 F: HELLVAULT run accounting through the real game event chain. The real Game methods (startMode, hurt,
// update -> respawn, win, finishArena, finishLinear) run headlessly with the same callbacks the view wires
// (onRunEnd / onRunDiscarded / onRunView / onActiveTime -> the OBSIGAMA bridge). Only drawing is stubbed.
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
  console: { ...console, warn() {} }, performance, setTimeout, clearTimeout, crypto: globalThis.crypto,
  document: { pointerLockElement: null, exitPointerLock() {} }, btoa, atob, Math, Date,
});
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8"), context);
const Game = vm.runInContext("Game", context);
const H = () => context.HELLVAULT_OBSIGAMA.HellvaultObsigama;

function fakeVault(files = new Map()) {
  return { files, adapter: { async exists(n) { return files.has(n); }, async read(n) { return files.get(n); }, async write(n, t) { files.set(n, t); } } };
}
const pluginFor = (v) => ({ app: { vault: { adapter: v.adapter, configDir: ".obsidian" }, plugins: { getPlugin: () => null } }, manifest: { id: "vault-shards" }, register() {} });
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const sessions = (b) => b.client.state.queue.filter((e) => e.type === "session").map((e) => e.payload.durationMs).join(",");

const noop = () => new Proxy({}, { get: () => () => {} });
/** The game as the view builds it, without a canvas: real logic, drawing stubbed. */
function headless(data, bridge) {
  const g = Object.create(Game.prototype);
  Object.assign(g, {
    sfx: noop(), music: noop(), noteNames: [], noteEntries: [{ name: "Note", path: "Note.md" }], wrap: noop(), lock() {}, names: ["Note"], art: noop(), state: "menu", tab: "main", time: 0, keys: new Set(), dupKills: new Map(),
    msgs: [], enemies: [], items: [], projs: [], parts: [], decor: [], crates: [], timeouts: [], cleanup: [], uid: 1, weapons: [true, false, false],
    overlay: { classList: { remove() {}, add() {} }, replaceChildren() {} }, data,
    opts: {
      data, onSave() {}, noteNames: [], getNoteNames: () => [], getNoteEntries: () => [], getPlayerName: () => "Player",
      onActiveTime: (s) => bridge.recordActiveTime(s),
      onRunPause: () => bridge.flushActiveTime(),
      onRunEnd: (kind, run) => bridge.endRun(data, kind, run),
      onRunDiscarded: (mode, saved) => bridge.discardRun(data, mode, saved),
      onRunView: (mode, saved, startup, runId) => bridge.viewRun(mode, saved, startup, runId),
      onKill: () => null,
    },
  });
  g.buildMenu = () => {}; g.render = () => {}; g.toast = () => {}; g.replenishCrates = () => {};
  return g;
}
const play = (g, b, s) => b.recordActiveTime(s); // what the frame loop reports while playing
const die = (g) => { g.state = "playing"; g.godMode = false; g.hurt(100000); };

test("arena death through hurt(): +1 run (defeat); a repeated finish adds nothing", async () => {
  const d = context.mergeData(null); d.progress.arenaUnlocked = true;
  const b = await H().init(pluginFor(fakeVault()), d); const g = headless(d, b);
  g.startMode("arena", true); play(g, b, 30); die(g);
  assert.equal(g.state, "dead");
  await settle();
  g.finishArena(); await settle();
  assert.equal(sessions(b), "30000");
  assert.equal(d.runs.arena, null, "the finished arena run is not kept as a saved run");
  b.client.destroy();
});

test("story death and respawn: the death counts, the run continues, no session; the win ends it once", async () => {
  const d = context.mergeData(null);
  const b = await H().init(pluginFor(fakeVault()), d); const g = headless(d, b);
  g.startMode("story", true); const id = g.run.runId; play(g, b, 40);
  die(g); assert.equal(g.state, "dead"); g.update(3.5);
  assert.equal(g.state, "playing", "respawned"); assert.equal(g.run.runId, id); assert.equal(g.run.deaths, 1);
  assert.equal(d.progress.stats.deaths, 1);
  await settle(); assert.equal(sessions(b), "");
  play(g, b, 20); g.win(); g.win(); await settle();
  assert.equal(sessions(b), "60000", "one victory session for the whole run, the second win() is the same run");
  // a new story run gets a new run id and its win counts again (the `first` flag is per run)
  g.startMode("story", true); assert.notEqual(g.run.runId, id); play(g, b, 15); g.win(); await settle();
  assert.equal(sessions(b), "60000,15000");
  b.client.destroy();
});

test("linear death respawns; the linear win counts once", async () => {
  const d = context.mergeData(null);
  const b = await H().init(pluginFor(fakeVault()), d); const g = headless(d, b);
  g.startMode("linear", true); play(g, b, 25); die(g); g.update(3.5); assert.equal(g.state, "playing");
  g.finishLinear(); g.finishLinear(); await settle();
  assert.equal(sessions(b), "25000");
  b.client.destroy();
});

test("closing Obsidian mid-run: the run is saved, not finalized; continuing after a restart keeps one run", async () => {
  const v = fakeVault(); const d = context.mergeData(null);
  let b = await H().init(pluginFor(v), d); let g = headless(d, b);
  g.startMode("story", true); const id = g.run.runId; play(g, b, 50); g.persist(); b.flushActiveTime(); await settle();
  b.client.destroy(); // Obsidian closed
  const d2 = JSON.parse(JSON.stringify(d));
  b = await H().init(pluginFor(fakeVault(new Map(v.files))), d2); g = headless(d2, b);
  assert.equal(d2.runs.story.runId, id, "the unfinished run is in the save");
  await settle(); assert.equal(sessions(b), "");
  g.startMode("story"); assert.equal(g.run.runId, id, "continued, not a new run"); play(g, b, 10); g.win(); await settle();
  assert.equal(sessions(b), "60000");
  b.client.destroy();
});

test("Start over: one abandoned run; starting over an untouched run adds nothing", async () => {
  const d = context.mergeData(null);
  const b = await H().init(pluginFor(fakeVault()), d); const g = headless(d, b);
  g.startMode("linear", true); play(g, b, 35); g.persist();
  g.startMode("linear", true); await settle();
  assert.equal(sessions(b), "35000");
  assert.equal(b.runRecords()[Object.keys(b.runRecords())[0]].outcome, "abandoned");
  g.startMode("linear", true); await settle();
  assert.equal(sessions(b), "35000");
  b.client.destroy();
});

test("IV-A.7 2.2: resuming a saved story run after restart via resume() (Escape) attributes active time and counts +1 run on win()", async () => {
  const v = fakeVault();
  const d = context.mergeData(null);
  let b = await H().init(pluginFor(v), d);
  let g = headless(d, b);
  g.startMode("story", true);
  play(g, b, 25); g.run.time = 25; g.persist();
  b.flushActiveTime(); await settle();
  const savedRunId = g.run.runId;
  b.client.destroy();

  // Simulate Obsidian restart: view opens at startup (startup=true -> currentRun=null), then player presses Escape -> resume()
  b = await H().init(pluginFor(v), d);
  g = headless(d, b);
  g.mode = "story"; g.world = { start: { x: 2, y: 2, a: 0 }, grid: new Uint8Array(64 * 64), anchors: [] };
  g.loadRun(d.runs.story);
  g.noteRunView("story", d.runs.story, true);
  g.resume(); // must re-attach currentRun!
  play(g, b, 35); g.run.time = 60;
  g.win();
  await settle();
  assert.equal(g.run.runId, savedRunId);
  assert.equal(sessions(b), "60000", "both pre-restart (25s) and post-resume (35s) active time counted in one session");
  // Re-calling win() does not add a second session
  g.win(); await settle();
  assert.equal(sessions(b), "60000");
  b.client.destroy();
});
