// Run sessions: victory / defeat / abandoned, continuation of saved runs, no double finalization.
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
  console, setTimeout, clearTimeout,
});
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8"), context);
const H = () => context.HELLVAULT_OBSIGAMA.HellvaultObsigama;

function fakePlugin(files = new Map()) {
  const adapter = {
    async exists(name) { return files.has(name); },
    async read(name) { return files.get(name); },
    async write(name, text) { files.set(name, text); },
  };
  return { files, plugin: { app: { vault: { adapter, configDir: ".obsidian" }, plugins: { getPlugin: () => null } }, manifest: { id: "vault-shards" }, register() {} } };
}
const settle = () => new Promise((r) => setTimeout(r, 30));
const data = () => context.mergeData(null);
const sessions = (b) => b.client.state.queue.filter((e) => e.type === "session").map((e) => e.payload.durationMs);
const stat = (b, id) => b.client.state.queue.filter((e) => e.type === "stat" && e.payload.id === id).reduce((a, e) => a + e.payload.value, 0);
const saved = (mode, time, extra = {}) => ({ mode, time, kills: 0, ...extra });

test("victory and defeat create one session each; a repeated end of the same run is ignored", async () => {
  const { plugin } = fakePlugin();
  const d = data();
  const b = await H().init(plugin, d);
  b.viewRun("story", null, false);
  b.endRun(d, "story", { kills: 1, time: 120 });
  b.endRun(d, "story", { kills: 1, time: 120 }); // e.g. replayed after a restart
  b.viewRun("arena", null, false);
  b.endRun(d, "arena", { kills: 5, time: 60, completedWave: 2 });
  await settle();
  assert.equal(JSON.stringify(sessions(b)), JSON.stringify([120000, 60000]));
  assert.equal(stat(b, "runs"), 2);
  b.client.destroy();
});

test("leaving a run (menu, closing the tab or Obsidian) creates no session and no run; continuing it later keeps one run", async () => {
  const { plugin, files } = fakePlugin();
  const d = data();
  let b = await H().init(plugin, d);
  b.viewRun("story", null, false);
  b.recordActiveTime(40);
  const run = saved("story", 40);
  d.runs.story = run; d.run = run;
  b.flushActiveTime(); // menu opened
  b.flushPartial(d); // tab closed
  await settle();
  assert.equal(JSON.stringify(sessions(b)), JSON.stringify([]));
  assert.equal(b.client.getStats().playtime_ms, 40000, "active time is still reported as a stat");
  b.client.destroy();
  // Obsidian restarted: the saved run is loaded, then continued from the menu
  b = await H().init(plugin, d);
  b.viewRun("story", run, true);
  b.viewRun("story", run, false);
  b.viewRun("story", run, false); // opened again
  await settle();
  assert.equal(JSON.stringify(sessions(b)), "[]", "continuing a saved run is not a new run");
  b.recordActiveTime(20);
  b.endRun(d, "story", { kills: 2, time: 60 });
  await settle();
  assert.equal(JSON.stringify(sessions(b)), JSON.stringify([60000]), "one session with the whole active time of the run");
  assert.equal(stat(b, "runs"), 1);
  b.client.destroy();
});

test("discarding a saved unfinished run with Start over is one abandoned session with its active time", async () => {
  const { plugin } = fakePlugin();
  const d = data();
  const b = await H().init(plugin, d);
  b.viewRun("linear", null, false);
  const run = saved("linear", 90.5);
  d.runs.linear = run;
  b.flushPartial(d);
  b.discardRun(d, "linear", run);
  b.discardRun(d, "linear", run); // repeated call
  b.viewRun("linear", null, false); // the new run starts
  await settle();
  assert.equal(JSON.stringify(sessions(b)), JSON.stringify([90500]));
  assert.equal(stat(b, "runs"), 0, "the local 'finished runs' stat is not increased by an abandoned run");
  b.endRun(d, "linear", { kills: 1, time: 30 });
  await settle();
  assert.equal(JSON.stringify(sessions(b)), JSON.stringify([90500, 30000]));
  b.client.destroy();
});

test("replacing a finished story or linear run is not an abandoned run", async () => {
  const { plugin } = fakePlugin();
  const d = data();
  const b = await H().init(plugin, d);
  b.viewRun("story", null, false);
  b.endRun(d, "story", { kills: 1, time: 200 });
  const won = saved("story", 260, { won: true });
  b.discardRun(d, "story", won);
  await settle();
  assert.equal(JSON.stringify(sessions(b)), JSON.stringify([200000]));
  b.client.destroy();
});

test("a discarded run that was never played (0 s) creates no session; reset drops saved runs without sessions", async () => {
  const { plugin } = fakePlugin();
  const d = data();
  const b = await H().init(plugin, d);
  b.viewRun("story", null, false);
  b.discardRun(d, "story", saved("story", 0));
  b.resetRuns();
  await settle();
  assert.equal(JSON.stringify(sessions(b)), JSON.stringify([]));
  b.client.destroy();
});

test("the run log is stored in its own file and survives a restart", async () => {
  const { plugin, files } = fakePlugin();
  const d = data();
  let b = await H().init(plugin, d);
  b.viewRun("arena", null, false);
  b.endRun(d, "arena", { kills: 1, time: 10, completedWave: 0 });
  await settle();
  b.client.destroy();
  assert.ok([...files.keys()].some((k) => k.endsWith("/obsigama-runs.json")));
  assert.ok([...files.keys()].every((k) => !k.endsWith("data.json")));
  b = await H().init(plugin, d);
  b.viewRun("arena", saved("arena", 10, { ended: true }), false);
  b.endRun(d, "arena", { kills: 1, time: 10, completedWave: 0 });
  await settle();
  assert.equal(JSON.stringify(sessions(b)), "[10000]", "after a restart the finished run is not counted again");
  b.client.destroy();
});

test("game hooks: Start over reports the discarded saved run, loading a mode reports the continued run", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "hellvault.js"), "utf8");
  assert.match(src, /if \(fresh && this\.data\.runs\[mode\]\) this\.noteRunDiscarded\(mode, this\.data\.runs\[mode\]\);/);
  assert.match(src, /this\.noteRunView\(mode, saved, false\);/);
  assert.match(src, /onRunDiscarded: \(mode, saved\) => this\.plugin\.obsigama\?\.discardRun/);
});

test("a stale repeated discard after the new run started does not count the abandoned run twice", async () => {
  const { plugin } = fakePlugin();
  const d = data();
  const b = await H().init(plugin, d);
  b.viewRun("linear", null, false);
  const run = saved("linear", 75, { kills: 3 });
  b.discardRun(d, "linear", run);
  b.viewRun("linear", null, false);
  b.discardRun(d, "linear", run); // same saved run reported again
  await settle();
  assert.equal(JSON.stringify(sessions(b)), "[75000]");
  b.client.destroy();
});
