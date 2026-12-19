import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setupAgy, agyStatus, restoreAgyEnvironment, detachAgyEnvironment } from "../src/setup/agy.js";
import { readAgyPresets } from "../src/setup/agy-presets.js";
import { runAgyModels } from "../test-support/agy-presets.js";
import { agySettingsFile } from "../src/shared/paths.js";
import { readStoredApiKey, loadConfig, saveConfig } from "../src/shared/config.js";
import { detachClientTakeover, takeoverPath } from "../src/setup/takeover.js";
import { backupPathsFor } from "../src/setup/backups.js";
import { restoreClient } from "../src/setup/restore.js";

let home;
const prior = { GEMINI_API_KEY: "previous-fixture-key", GOOGLE_GEMINI_BASE_URL: "https://previous.invalid" };
beforeEach(() => {
  mock.restoreAll();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "aerial-agy-setup-"));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, AERIAL_CONFIG_DIR: path.join(home, "aerial"), AERIAL_API_KEY: "aerial-agy-fixture-key" });
});

function fixture(initial = prior) {
  const state = { values: { ...initial }, writes: 0, reads: 0, failNextWrite: false };
  state.options = { platform: "win32", run(file, args, options) {
    assert.equal(file, "powershell.exe");
    if (options.input === undefined) {
      state.reads++;
      return { status: 0, stdout: JSON.stringify(state.values), stderr: "" };
    }
    state.writes++;
    const values = JSON.parse(options.input);
    if (state.failNextWrite) {
      state.failNextWrite = false;
      state.values.GEMINI_API_KEY = values.GEMINI_API_KEY;
      return { status: 1, stderr: "do not expose fixture secret", stdout: "" };
    }
    state.values = values;
    return { status: 0, stdout: "", stderr: "" };
  } };
  return state;
}

function writeSettings(value) {
  const file = agySettingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}
const ledgerPath = () => `${agySettingsFile()}.aerial-env.json`;
const setup = (registry, extra = {}) => setupAgy({ model: "gemini-4-neon", presets: readAgyPresets(runAgyModels), environmentOptions: registry.options, ...extra });

test("agy setup merges settings, persists environment, and records the exact pre-setup state privately", () => {
  const original = '{"modelProvider":"other","model":"old","theme":"dark","customModelsConfig":{"otherOption":true,"customModels":{"other":{"modelName":"keep"}}}}\n';
  const file = writeSettings(original);
  const registry = fixture();
  const result = setup(registry);
  assert.equal(file, path.join(home, ".gemini", "antigravity-cli", "settings.json"));
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(doc.theme, "dark");
  assert.equal(doc.modelProvider, "gemini");
  assert.equal(doc.model, "Gemini 4 Neon (Medium)");
  assert.equal(doc.customModelsConfig.otherOption, true);
  assert.deepEqual(doc.customModelsConfig.customModels.other, { modelName: "keep" });
  assert.deepEqual(doc.customModelsConfig, JSON.parse(original).customModelsConfig);
  assert.equal(Object.hasOwn(doc.customModelsConfig.customModels, "aerial"), false);
  assert.equal(result.effort, "medium");
  assert.equal(result.clientModel, "Gemini 4 Neon (Medium)");
  assert.equal(fs.readFileSync(result.backup, "utf8"), original);
  const ledger = JSON.parse(fs.readFileSync(ledgerPath(), "utf8"));
  assert.deepEqual(ledger.original, prior);
  assert.deepEqual(ledger.backups[result.backup], prior);
  assert.deepEqual(ledger.applied, registry.values);
  assert.equal(ledger.pending, null);
  assert.equal(ledger.active, true);
  assert.equal(ledger.managedBackups[result.backup], false);
  assert.deepEqual(registry.values, { GEMINI_API_KEY: readStoredApiKey(), GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:18181" });
  assert.ok(!JSON.stringify(result).includes(readStoredApiKey()));
  if (process.platform !== "win32") assert.equal(fs.statSync(ledgerPath()).mode & 0o777, 0o600);
});

test("repeated setup keeps the original environment and pairs each config backup with its own environment", () => {
  const registry = fixture();
  setup(registry);
  const firstEnvironment = { ...registry.values };
  const firstSettings = fs.readFileSync(agySettingsFile(), "utf8");
  saveConfig({ ...loadConfig(), port: 18555 });
  const second = setup(registry);
  const ledger = JSON.parse(fs.readFileSync(ledgerPath(), "utf8"));
  assert.deepEqual(ledger.original, prior);
  assert.deepEqual(ledger.backups[second.backup], firstEnvironment);
  assert.equal(ledger.managedBackups[second.backup], true);
  assert.equal(registry.values.GOOGLE_GEMINI_BASE_URL, "http://127.0.0.1:18555");
  assert.equal(fs.readFileSync(second.backup, "utf8"), firstSettings);
  restoreAgyEnvironment(agySettingsFile(), second.backup, registry.options);
  assert.deepEqual(registry.values, firstEnvironment);
  assert.deepEqual(JSON.parse(fs.readFileSync(ledgerPath(), "utf8")).applied, firstEnvironment);
});

test("agy setup persists each selected effort in its native model label and retains the original baseline", () => {
  const original = '{"modelProvider":"other","model":"original","theme":"dark"}\n';
  const file = writeSettings(original);
  const registry = fixture();
  for (const [effort, label] of [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "XHigh"]]) {
    const result = setup(registry, { effort });
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(doc.model, `Gemini 4 Neon (${label})`);
    assert.equal(result.clientModel, doc.model);
    assert.equal(result.effort, effort);
    const status = agyStatus({ env: registry.values, environmentOptions: registry.options });
    assert.equal(status.state, "aerial");
    assert.equal(status.model, "gemini-4-neon");
    assert.equal(status.effort, effort);
    assert.equal(JSON.parse(fs.readFileSync(takeoverPath(file), "utf8")).original, original);
    assert.deepEqual(JSON.parse(fs.readFileSync(ledgerPath(), "utf8")).original, prior);
  }
  detachClientTakeover({ target: "agy", file });
  detachAgyEnvironment(file, registry.options);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(registry.values, prior);
});

test("agy setup normalizes an explicit effort and rejects unsupported efforts before changing settings or environment", () => {
  const file = writeSettings({ model: "original" });
  const original = fs.readFileSync(file, "utf8");
  const registry = fixture();
  for (const effort of [null, "", "minimal", "max", "ultra", "ultracode", "invalid"]) {
    assert.throws(() => setup(registry, { effort }), /Invalid --effort/);
    assert.equal(fs.readFileSync(file, "utf8"), original);
  }
  assert.equal(registry.reads, 0);
  assert.equal(registry.writes, 0);
  assert.equal(fs.existsSync(ledgerPath()), false);
  assert.equal(fs.existsSync(takeoverPath(file)), false);
  assert.deepEqual(backupPathsFor(file), []);
  assert.equal(setup(registry, { effort: " HIGH " }).effort, "high");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).model, "Gemini 4 Neon (High)");
});

test("agy keeps user settings edited between two managed presets", () => {
  const registry = fixture();
  const file = writeSettings({ model: "original", theme: "dark" });
  setup(registry);
  writeSettings({ ...JSON.parse(fs.readFileSync(file, "utf8")), theme: "light" });
  setup(registry, { effort: "high" });
  detachClientTakeover({ target: "agy", file });
  detachAgyEnvironment(file, registry.options);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { model: "original", theme: "light" });
  assert.deepEqual(registry.values, prior);
});

test("teardown after changing effort preserves later manual model and unrelated settings edits", () => {
  const file = writeSettings({ modelProvider: "gemini", model: "Gemini 4 Neon (Low)", theme: "dark" });
  const registry = fixture();
  setup(registry, { effort: "high" });
  setup(registry, { effort: "xhigh" });
  const edited = { ...JSON.parse(fs.readFileSync(file, "utf8")), model: "Gemini 4 Neon (Medium)", theme: "light" };
  writeSettings(edited);
  assert.equal(agyStatus({ environmentOptions: registry.options }).effort, "medium");
  detachClientTakeover({ target: "agy", file });
  detachAgyEnvironment(file, registry.options);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), edited);
  assert.deepEqual(registry.values, prior);
});

test("teardown preserves later environment edits and restores the original values still managed", () => {
  const registry = fixture();
  setup(registry);
  registry.values.GEMINI_API_KEY = "later-user-key";
  detachClientTakeover({ target: "agy", file: agySettingsFile() });
  const result = detachAgyEnvironment(agySettingsFile(), registry.options);
  assert.equal(result.detached, true);
  assert.deepEqual(registry.values, { ...prior, GEMINI_API_KEY: "later-user-key" });
  assert.equal(fs.existsSync(ledgerPath()), false);
  assert.ok(fs.readdirSync(path.dirname(agySettingsFile())).some(name => name.includes(".aerial-env.json.detached-")));
  assert.deepEqual(detachAgyEnvironment(agySettingsFile(), { run() { assert.fail("no registry access without a journal"); } }), { detached: false, reason: "not_managed" });
});

test("fresh setup and teardown remove the generated settings and restore absent environment values", () => {
  const registry = fixture({ GEMINI_API_KEY: null, GOOGLE_GEMINI_BASE_URL: null });
  setup(registry);
  assert.equal(JSON.parse(fs.readFileSync(takeoverPath(agySettingsFile()), "utf8")).original, null);
  detachClientTakeover({ target: "agy", file: agySettingsFile() });
  detachAgyEnvironment(agySettingsFile(), registry.options);
  assert.equal(fs.existsSync(agySettingsFile()), false);
  assert.deepEqual(registry.values, { GEMINI_API_KEY: null, GOOGLE_GEMINI_BASE_URL: null });
});

test("restoring effort after a fresh setup still removes generated settings on teardown", () => {
  const registry = fixture({ GEMINI_API_KEY: null, GOOGLE_GEMINI_BASE_URL: null });
  setup(registry, { effort: "low" });
  setup(registry, { effort: "high" });
  restoreClient("agy", { environmentOptions: registry.options });
  assert.equal(agyStatus({ environmentOptions: registry.options }).effort, "low");
  assert.equal(JSON.parse(fs.readFileSync(takeoverPath(agySettingsFile()), "utf8")).original, null);
  detachClientTakeover({ target: "agy", file: agySettingsFile() });
  detachAgyEnvironment(agySettingsFile(), registry.options);
  assert.equal(fs.existsSync(agySettingsFile()), false);
  assert.deepEqual(registry.values, { GEMINI_API_KEY: null, GOOGLE_GEMINI_BASE_URL: null });
});

test("status uses persistent state, hides keys, and treats an old shell as needing restart rather than failure", () => {
  const registry = fixture();
  setup(registry);
  const oldShell = agyStatus({ env: {}, environmentOptions: registry.options });
  assert.equal(oldShell.state, "aerial");
  assert.equal(oldShell.effort, "medium");
  assert.equal(oldShell.restartRequired, true);
  assert.ok(!JSON.stringify(oldShell).includes(readStoredApiKey()));
  assert.equal(agyStatus({ env: registry.values, environmentOptions: registry.options }).restartRequired, false);
  registry.values.GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:9999";
  const stale = agyStatus({ environmentOptions: registry.options });
  assert.equal(stale.state, "aerial-stale");
  assert.deepEqual(stale.conflicts, [{ source: "user environment", key: "GOOGLE_GEMINI_BASE_URL" }]);
  registry.values.GEMINI_API_KEY = "later-user-secret";
  const drift = agyStatus({ environmentOptions: registry.options });
  assert.equal(drift.state, "aerial-drift");
  assert.deepEqual(drift.conflicts.map(item => item.key), ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"]);
  assert.ok(!JSON.stringify(drift).includes("later-user-secret"));
});

test("setup after restoring pre-Aerial config starts a new environment baseline", () => {
  const file = writeSettings({ model: "original-provider-model" });
  const registry = fixture();
  const first = setup(registry);
  fs.writeFileSync(file, fs.readFileSync(first.backup));
  restoreAgyEnvironment(file, first.backup, registry.options);
  registry.values = { GEMINI_API_KEY: "new-google-key", GOOGLE_GEMINI_BASE_URL: "https://new-google.invalid" };
  const newBaseline = { ...registry.values };
  setup(registry);
  const state = JSON.parse(fs.readFileSync(ledgerPath(), "utf8"));
  assert.deepEqual(state.original, newBaseline);
  assert.deepEqual(state.backups[first.backup], prior, "older restore snapshots remain usable");
  detachClientTakeover({ target: "agy", file });
  detachAgyEnvironment(file, registry.options);
  assert.deepEqual(registry.values, newBaseline);
});

test("an existing identical built-in preset keeps its exact original config and gains no implicit Aerial ownership", () => {
  const original = '{ "modelProvider": "gemini", "model": "Gemini 4 Neon (Medium)", "customModelsConfig": { "customModels": { "personal": { "modelName": "keep" } } } }\n';
  const file = writeSettings(original);
  const registry = fixture();
  assert.equal(agyStatus({ environmentOptions: registry.options }).state, "not-aerial");
  assert.equal(registry.reads, 0, "an ordinary Google preset must not query Aerial environment state");
  const first = setup(registry);
  assert.equal(first.baseline, "original");
  assert.equal(JSON.parse(fs.readFileSync(takeoverPath(file), "utf8")).original, original);
  restoreClient("agy", { environmentOptions: registry.options });
  assert.equal(fs.readFileSync(file, "utf8"), original);
  const restored = JSON.parse(fs.readFileSync(ledgerPath(), "utf8"));
  assert.equal(restored.active, false);
  const reads = registry.reads;
  assert.equal(agyStatus({ environmentOptions: registry.options }).state, "not-aerial");
  assert.equal(registry.reads, reads, "restored ordinary Google config is no longer managed");
  registry.values = { GEMINI_API_KEY: "new-google-key", GOOGLE_GEMINI_BASE_URL: "https://new-google.invalid" };
  const newBaseline = { ...registry.values };
  setup(registry);
  assert.deepEqual(JSON.parse(fs.readFileSync(ledgerPath(), "utf8")).original, newBaseline);
  assert.equal(JSON.parse(fs.readFileSync(takeoverPath(file), "utf8")).original, original);
  detachClientTakeover({ target: "agy", file });
  detachAgyEnvironment(file, registry.options);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(registry.values, newBaseline);
});

test("agy setup rejects IDs without an installed preset before changing settings", () => {
  const registry = fixture();
  for (const model of [undefined, "gemini-test", "gemini-4-neon-latest", "models/gemini-4-neon", "claude-test"]) {
    assert.throws(() => setup(registry, { model }), /manual --settings and --model/);
  }
  assert.equal(registry.reads, 0);
  assert.equal(registry.writes, 0);
  assert.equal(fs.existsSync(agySettingsFile()), false);
});

test("setup and restore identify upstream models independently of the native display label", () => {
  const registry = fixture();
  setup(registry, { model: "gemini-future", effort: "high" });
  setup(registry, { model: "gemini-4-carbon" });
  assert.equal(agyStatus({ environmentOptions: registry.options }).model, "gemini-4-carbon");
  restoreClient("agy", { environmentOptions: registry.options });
  const status = agyStatus({ environmentOptions: registry.options });
  assert.equal(status.clientModel, "Future display label");
  assert.equal(status.model, "gemini-future");
  assert.equal(status.effort, "high");
});

test("manual Aerial config without an environment journal requires explicit recovery before detach", () => {
  const registry = fixture();
  setup(registry);
  fs.unlinkSync(ledgerPath());
  const writes = registry.writes;
  assert.throws(() => detachAgyEnvironment(agySettingsFile(), registry.options), /no environment recovery journal/);
  assert.equal(registry.writes, writes);
  const status = agyStatus({ environmentOptions: registry.options });
  assert.equal(status.state, "aerial-drift");
  assert.match(status.warning, /cannot be restored automatically/);
  assert.ok(!JSON.stringify(status).includes(readStoredApiKey()));
});

test("missing and unrelated configuration never reads the user environment", () => {
  const environmentOptions = { platform: "win32", run() { assert.fail("must not inspect registry"); } };
  const missing = agyStatus({ environmentOptions });
  assert.equal(missing.state, "missing");
  assert.equal(Object.hasOwn(missing, "effort"), false);
  writeSettings({ model: "other" });
  const unrelated = agyStatus({ environmentOptions });
  assert.equal(unrelated.state, "not-aerial");
  assert.equal(Object.hasOwn(unrelated, "effort"), false);
});

test("status does not infer a Gemini effort from an unrecognized managed model", () => {
  const registry = fixture();
  setup(registry, { effort: "high" });
  writeSettings({ modelProvider: "gemini", model: "Gemini 4 Neon (Unknown)" });
  const status = agyStatus({ environmentOptions: registry.options });
  assert.equal(status.state, "aerial-drift");
  assert.equal(Object.hasOwn(status, "effort"), false);
  assert.equal(status.model, undefined);
});

test("invalid nested settings and unsupported platforms leave config and environment untouched", () => {
  const registry = fixture();
  for (const value of ["[broken", [], { customModelsConfig: null }, { customModelsConfig: { customModels: [] } }, { customModelsConfig: { customModels: { aerial: { modelFeatures: null } } } }]) {
    writeSettings(value);
    const before = fs.readFileSync(agySettingsFile(), "utf8");
    assert.throws(() => setup(registry), /configuration|modelFeatures/);
    assert.equal(fs.readFileSync(agySettingsFile(), "utf8"), before);
  }
  assert.equal(registry.reads, 0);
  assert.equal(registry.writes, 0);
  writeSettings({ model: "old" });
  assert.throws(() => setupAgy({ model: "gemini-4-neon", environmentOptions: { platform: "linux", run() { assert.fail(); } } }), /only on Windows/);
  assert.equal(fs.existsSync(ledgerPath()), false);
});

test("corrupt recovery journals and missing environment snapshots fail before registry writes", () => {
  const registry = fixture();
  setup(registry);
  const writes = registry.writes;
  assert.throws(() => restoreAgyEnvironment(agySettingsFile(), "missing-backup", registry.options), /no environment snapshot/);
  fs.writeFileSync(ledgerPath(), '{"secret":"broken-fixture-secret"');
  for (const operation of [() => setup(registry), () => detachAgyEnvironment(agySettingsFile(), registry.options), () => restoreAgyEnvironment(agySettingsFile(), "backup", registry.options)]) {
    assert.throws(operation, error => /Invalid agy environment/.test(error.message) && !error.message.includes("broken-fixture-secret"));
  }
  assert.equal(registry.writes, writes);
});

test("an environment write failure rolls back partial changes without creating config or journals", () => {
  const registry = fixture();
  registry.failNextWrite = true;
  assert.throws(() => setup(registry), /were restored/);
  assert.deepEqual(registry.values, prior);
  assert.equal(fs.existsSync(agySettingsFile()), false);
  assert.equal(fs.existsSync(ledgerPath()), false);
  assert.equal(fs.existsSync(takeoverPath(agySettingsFile())), false);
});

test("failure completing setup restores config, takeover journal, environment journal and registry", () => {
  const registry = fixture();
  const original = '{"model":"original-provider"}\n';
  writeSettings(original);
  setup(registry);
  const files = [agySettingsFile(), takeoverPath(agySettingsFile()), ledgerPath()];
  const before = files.map(file => fs.readFileSync(file, "utf8"));
  const backups = backupPathsFor(agySettingsFile());
  const environment = { ...registry.values };
  const rename = fs.renameSync;
  let ledgerWrites = 0;
  mock.method(fs, "renameSync", (from, to) => {
    if (to === ledgerPath() && ++ledgerWrites === 2) throw new Error("simulated completing-journal failure");
    return rename(from, to);
  });
  assert.throws(() => setup(registry), /were restored/);
  assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), before);
  assert.deepEqual(registry.values, environment);
  assert.deepEqual(backupPathsFor(agySettingsFile()), backups, "failed setup must not leave an unpaired latest backup");
  restoreClient("agy", { environmentOptions: registry.options });
  assert.equal(fs.readFileSync(agySettingsFile(), "utf8"), original);
  assert.deepEqual(registry.values, prior);
});

test("restore after teardown reactivates the archived paired environment without altering its archive", () => {
  const registry = fixture();
  writeSettings({ model: "original-provider" });
  setup(registry);
  const firstEnvironment = { ...registry.values };
  setup(registry);
  const file = agySettingsFile();
  detachClientTakeover({ target: "agy", file, backups: backupPathsFor(file) });
  detachAgyEnvironment(file, registry.options);
  assert.deepEqual(registry.values, prior);
  const archive = path.join(path.dirname(file), fs.readdirSync(path.dirname(file)).find(name => name.includes(".aerial-env.json.detached-")));
  const archived = fs.readFileSync(archive, "utf8");
  const detachedConfig = fs.readFileSync(file, "utf8");
  registry.failNextWrite = true;
  assert.throws(() => restoreClient("agy", { environmentOptions: registry.options }), /previous state was restored/);
  assert.equal(fs.readFileSync(file, "utf8"), detachedConfig);
  assert.deepEqual(registry.values, prior);
  assert.equal(fs.existsSync(ledgerPath()), false);
  assert.equal(fs.readFileSync(archive, "utf8"), archived);
  restoreClient("agy", { environmentOptions: registry.options });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).model, "Gemini 4 Neon (Medium)");
  assert.deepEqual(registry.values, firstEnvironment);
  const active = JSON.parse(fs.readFileSync(ledgerPath(), "utf8"));
  assert.deepEqual(active.original, prior);
  assert.deepEqual(active.applied, firstEnvironment);
  assert.equal(active.pending, null);
  assert.equal(active.active, true);
  assert.equal(fs.readFileSync(archive, "utf8"), archived);
  detachClientTakeover({ target: "agy", file, backups: backupPathsFor(file) });
  detachAgyEnvironment(file, registry.options);
  assert.deepEqual(registry.values, prior);
});

test("unpaired manual Aerial backup restore fails and restores the current configuration", () => {
  const registry = fixture();
  const original = '{"model":"original-provider"}\n';
  const file = writeSettings(original);
  fs.writeFileSync(`${file}.aerial-backup-2026-12-01T00-00-00-000Z`, '{"model":"Aerial Gemini"}\n');
  assert.throws(() => restoreClient("agy", { environmentOptions: registry.options }), /no matching environment recovery journal/);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(registry.values, prior);
  assert.equal(registry.reads, 0);
  assert.equal(registry.writes, 0);
});

test("failed restore and failed journal archive preserve their previous environment and ledger", () => {
  const registry = fixture();
  writeSettings({ model: "old" });
  const result = setup(registry);
  const ledger = fs.readFileSync(ledgerPath(), "utf8");
  const environment = { ...registry.values };
  registry.failNextWrite = true;
  assert.throws(() => restoreAgyEnvironment(agySettingsFile(), result.backup, registry.options), /previous state was restored/);
  assert.deepEqual(registry.values, environment);
  assert.equal(fs.readFileSync(ledgerPath(), "utf8"), ledger);
  const rename = fs.renameSync;
  mock.method(fs, "renameSync", (from, to) => {
    if (String(to).includes(".aerial-env.json.detached-")) throw new Error("archive failed");
    return rename(from, to);
  });
  assert.throws(() => detachAgyEnvironment(agySettingsFile(), registry.options), /previous state was restored/);
  assert.deepEqual(registry.values, environment);
  assert.equal(fs.readFileSync(ledgerPath(), "utf8"), ledger);
});
