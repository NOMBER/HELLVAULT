// IV-A.6 E: Kill Log export. Realistic adapter: folders must exist before a file is written (as in Obsidian's
// FileSystemAdapter), hidden `.obsidian` paths are reachable only through the adapter, writes can be lost.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const context = vm.createContext({
  module: { exports: {} },
  require(name) {
    if (name === "obsidian") return { Plugin: class {}, ItemView: class {}, PluginSettingTab: class {}, Notice: class {}, Setting: class {}, Modal: class {} };
    throw new Error(`Unexpected dependency: ${name}`);
  },
  console: { ...console, warn() {} }, setTimeout, clearTimeout, crypto: globalThis.crypto,
});
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8"), context);
const K = vm.runInContext("HV_KILLS", context);
const Plugin = vm.runInContext("VaultShardsPlugin", context);
const DIR = ".obsidian/plugins/vault-shards";
const CTX = { configDir: ".obsidian", pluginDir: DIR };

function fsAdapter() {
  const files = new Map(); const dirs = new Set([""]); const f = { drop: null };
  const parent = (p) => p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
  return {
    files, dirs, f,
    async exists(p) { return files.has(p) || dirs.has(p); },
    async read(p) { if (!files.has(p)) throw new Error("ENOENT " + p); return files.get(p); },
    async write(p, t) { if (!dirs.has(parent(p))) throw new Error("ENOENT: no such directory " + parent(p)); if (f.drop && f.drop.test(p)) return; files.set(p, t); },
    async mkdir(p) { if (!dirs.has(parent(p))) throw new Error("ENOENT parent " + p); dirs.add(p); },
    async remove(p) { files.delete(p); },
  };
}
function plugin(adapter) {
  const p = Object.create(Plugin.prototype);
  p.app = { vault: { adapter, configDir: ".obsidian" } };
  p.manifest = { id: "vault-shards", dir: DIR };
  p.data = context.mergeData(null);
  return p;
}
const rows = [
  { at: Date.UTC(2026, 11, 1, 10), time: 12, type: "quill", noteName: "=HYPERLINK(\"http://x\")", notePath: "a.md", mode: "arena", player: "@p" },
  { at: Date.UTC(2026, 11, 2, 10), time: 30, type: "spam", noteName: "+cmd", notePath: "b.md", mode: "story", player: "-x" },
];

test("CSV: formula-like text is neutralised (0.x wrote =HYPERLINK(...) as a live formula)", () => {
  const csv = K.toCSV(rows);
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/x""\)"/);
  assert.match(csv, /,'\+cmd,/);
  assert.match(csv, /,'-x\n/);
  assert.doesNotMatch(csv, /,=/);
});

test("default folder <pluginDir>/exports is created inside the hidden config folder; the file is read back", async () => {
  const a = fsAdapter(); a.dirs.add(".obsidian"); a.dirs.add(".obsidian/plugins"); a.dirs.add(DIR);
  const res = await plugin(a).writeKillExport("csv", rows, "");
  assert.equal(res.folder, DIR + "/exports");
  assert.match(res.path, /^\.obsidian\/plugins\/vault-shards\/exports\/HELLVAULT kill log \d{4}-\d\d-\d\d \d\d-\d\d-\d\d\.csv$/);
  assert.equal(res.count, 2);
  assert.ok(a.files.get(res.path).startsWith("date_utc,"));
});

test("never overwrites: a second export in the same second gets a suffix; earlier exports stay", async () => {
  const a = fsAdapter(); a.dirs.add(".obsidian"); a.dirs.add(".obsidian/plugins"); a.dirs.add(DIR);
  const p = plugin(a);
  const r1 = await p.writeKillExport("json", rows, "Exports/HV");
  const r2 = await p.writeKillExport("json", rows.slice(0, 1), "Exports/HV");
  assert.notEqual(r1.path, r2.path);
  assert.equal(JSON.parse(a.files.get(r1.path)).length, 2);
  assert.equal(JSON.parse(a.files.get(r2.path)).length, 1);
  assert.match(r1.path, /^Exports\/HV\//);
});

test("refused folders: traversal, absolute/external, the plugin folder (saves, kill archive), the config folder", async () => {
  for (const [input, code] of [["../outside", "traversal"], ["a/../../b", "traversal"], ["/etc", "absolute"], ["C:\\Users\\x", "absolute"], ["~/x", "absolute"],
    [DIR, "plugin"], [DIR + "/kills", "plugin"], [".obsidian", "config"], [".obsidian/snippets", "config"]]) {
    assert.equal(K.exportFolder(input, CTX).error, code, input);
  }
  assert.equal(K.exportFolder(DIR + "/exports/old", CTX).ok, true);
  assert.equal(K.exportFolder("  Exports//HV/ ", CTX).path, "Exports/HV");
  const a = fsAdapter();
  await assert.rejects(plugin(a).writeKillExport("csv", rows, DIR + "/kills"));
  assert.equal(a.files.size, 0);
});

test("no false success: a write that did not reach the disk is reported as an error", async () => {
  const a = fsAdapter(); a.dirs.add(".obsidian"); a.dirs.add(".obsidian/plugins"); a.dirs.add(DIR); a.f.drop = /exports/;
  await assert.rejects(plugin(a).writeKillExport("csv", rows, ""), /ENOENT/);
});

test("export stays local and the Kill Log can still be cleared after restarts", async () => {
  const a = fsAdapter(); a.dirs.add(".obsidian"); a.dirs.add(".obsidian/plugins"); a.dirs.add(DIR);
  const opts = { setTimer: () => null, clearTimer: () => {} };
  let k = await new K.KillArchive(a, DIR, opts).open();
  for (const r of rows) k.add({ ...r, noteName: "N", notePath: "N.md" });
  await k.flush();
  await plugin(a).writeKillExport("csv", await k.all(), "");
  k = await new K.KillArchive(a, DIR, opts).open();
  assert.equal((await k.all()).length, 2);
  assert.equal(await k.clear({}), 2);
  k = await new K.KillArchive(a, DIR, opts).open();
  assert.equal((await k.all()).length, 0);
  assert.equal([...a.files.keys()].filter((f) => f.includes("/exports/")).length, 1, "the export file is not touched by clearing");
});

test("IV-A.7 2.1: vaultSubpath keeps system dialog selection inside the vault (POSIX and Windows)", () => {
  const eq = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));
  eq(K.vaultSubpath("/Users/me/Vault", "/Users/me/Vault/Exports/Kills"), { ok: true, path: "Exports/Kills" });
  eq(K.vaultSubpath("/Users/me/Vault/", "/Users/me/Vault"), { ok: true, path: "" });
  eq(K.vaultSubpath("/Users/me/Vault", "/Users/me/Other"), { ok: false, error: "outside" });
  eq(K.vaultSubpath("/Users/me/Vault", "/Users/me/Vault2/sub"), { ok: false, error: "outside" });
  eq(K.vaultSubpath("C:\\Vault", "c:\\vault\\Games\\HV"), { ok: true, path: "Games/HV" });
  eq(K.vaultSubpath("C:\\Vault", "D:\\Other"), { ok: false, error: "outside" });
});

test("IV-A.7 2.1: listVaultFolders returns only valid in-vault folders and excludes configDir/pluginDir", () => {
  const files = [
    { path: "/", children: [] },
    { path: "Exports", children: [] },
    { path: "Games/HELLVAULT", children: [] },
    { path: ".obsidian", children: [] },
    { path: ".obsidian/plugins/vault-shards", children: [] },
    { path: "note.md" }, // not a folder (no children array)
  ];
  const list = K.listVaultFolders(files, { configDir: ".obsidian", pluginDir: ".obsidian/plugins/vault-shards" });
  assert.equal(JSON.stringify(list), JSON.stringify(["Exports", "Games/HELLVAULT"]));
});
