import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setupAgy as configureAgy } from "../src/setup/agy.js";
import { readAgyPresets } from "../src/setup/agy-presets.js";
import { runAgyModels } from "../test-support/agy-presets.js";
import { restoreClient, restoreAllClients, detachAllClients } from "../src/setup/restore.js";
import { takeoverPath } from "../src/setup/takeover.js";
import { agySettingsFile, claudeSettingsFile, codexConfigFile } from "../src/shared/paths.js";

const setupAgy = options => configureAgy({ presets: readAgyPresets(runAgyModels), ...options });
const previousEnvironment = { GEMINI_API_KEY: "previous-recovery-fixture-key", GOOGLE_GEMINI_BASE_URL: "https://previous.invalid" };
const previousSettings = '{"modelProvider":"other","model":"original","theme":"dark","customModelsConfig":{"customModels":{"personal":{"modelName":"gemini-api://gemini-user-model","label":"Personal"}}}}\n';

function prepare(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aerial-agy-recovery-"));
  const overrides = {
    HOME: home, USERPROFILE: home,
    AERIAL_CONFIG_DIR: path.join(home, "aerial"),
    CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    AERIAL_API_KEY: "aerial-recovery-fixture-key",
    AERIAL_UPSTREAM_PROXY: undefined
  };
  const oldEnvironment = Object.fromEntries(Object.keys(overrides).map(name => [name, process.env[name]]));
  const apply = values => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(overrides);
  t.after(() => apply(oldEnvironment));
  for (const file of [agySettingsFile(), codexConfigFile(), claudeSettingsFile()]) {
    assert.ok(!path.relative(home, file).startsWith(".."), "all clients must remain inside the isolated home");
  }
  const file = agySettingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, previousSettings);
  const registry = { values: { ...previousEnvironment }, writes: 0, failNextWrite: false };
  const environmentOptions = {
    platform: "win32",
    run(command, args, options) {
      assert.equal(command, "powershell.exe");
      assert.ok(!JSON.stringify(args).includes("fixture-key"));
      if (options.input === undefined) return { status: 0, stdout: JSON.stringify(registry.values), stderr: "" };
      registry.writes++;
      const desired = JSON.parse(options.input);
      if (registry.failNextWrite) {
        registry.failNextWrite = false;
        // Model a terminated child after its first persistent write. The
        // coordinator must recover even when PowerShell could not roll back.
        registry.values.GEMINI_API_KEY = desired.GEMINI_API_KEY;
        return { status: 1, stdout: "", stderr: "private-fixture-key must never reach callers" };
      }
      registry.values = desired;
      return { status: 0, stdout: "", stderr: "" };
    }
  };
  setupAgy({ model: "gemini-4-neon", environmentOptions });
  const files = [file, takeoverPath(file), `${file}.aerial-env.json`];
  const configured = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(configured.modelProvider, "gemini");
  assert.equal(configured.model, "Gemini 4 Neon (Medium)");
  assert.deepEqual(configured.customModelsConfig, JSON.parse(previousSettings).customModelsConfig);
  assert.equal(Object.hasOwn(configured.customModelsConfig.customModels, "aerial"), false);
  assert.equal(fs.existsSync(files[1]), true, "takeover journal records ownership without a custom model marker");
  const snapshot = () => files.map(name => fs.readFileSync(name, "utf8"));
  return { file, registry, environmentOptions, files, snapshot };
}

test("detachAllClients refuses a missing agy environment journal before changing managed configuration", t => {
  const fixture = prepare(t);
  const before = fixture.snapshot();
  const environment = { ...fixture.registry.values };
  const writes = fixture.registry.writes;
  fs.unlinkSync(fixture.files[2]);

  const result = detachAllClients({ environmentOptions: fixture.environmentOptions });

  assert.equal(result.ok, false);
  assert.equal(result.results.agy.ok, false);
  assert.match(result.results.agy.error, /environment recovery journal is missing/);
  assert.equal(fs.readFileSync(fixture.file, "utf8"), before[0]);
  assert.equal(fs.readFileSync(fixture.files[1], "utf8"), before[1]);
  assert.deepEqual(fixture.registry.values, environment);
  assert.equal(fixture.registry.writes, writes);
  assert.equal(result.results.codex.ok, true);
  assert.equal(result.results.claude.ok, true);
});

test("restoreClient rolls back agy configuration and environment after a partial environment write", t => {
  const fixture = prepare(t);
  setupAgy({ model: "gemini-4-neon", effort: "high", environmentOptions: fixture.environmentOptions });
  const before = fixture.snapshot();
  const environment = { ...fixture.registry.values };
  fixture.registry.failNextWrite = true;

  assert.throws(() => restoreClient("agy", { environmentOptions: fixture.environmentOptions }), error => {
    assert.match(error.message, /previous state was restored/);
    assert.ok(!error.message.includes("fixture-key"));
    return true;
  });

  assert.deepEqual(fixture.snapshot(), before);
  assert.deepEqual(fixture.registry.values, environment);
  const restored = restoreClient("agy", { environmentOptions: fixture.environmentOptions });
  assert.equal(restored.restored, true);
  assert.equal(JSON.parse(fs.readFileSync(fixture.file, "utf8")).model, "Gemini 4 Neon (Medium)");
  assert.deepEqual(fixture.registry.values, environment);
});

test("restoring an earlier agy effort keeps the original teardown baseline", t => {
  const fixture = prepare(t);
  setupAgy({ model: "gemini-4-neon", effort: "high", environmentOptions: fixture.environmentOptions });
  restoreClient("agy", { environmentOptions: fixture.environmentOptions });
  const state = JSON.parse(fs.readFileSync(takeoverPath(fixture.file), "utf8"));
  assert.equal(state.original, previousSettings);
  assert.equal(JSON.parse(state.applied).model, "Gemini 4 Neon (Medium)");
  assert.equal(state.pending, null);

  const result = detachAllClients({ environmentOptions: fixture.environmentOptions });
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(fixture.file, "utf8"), previousSettings);
  assert.deepEqual(fixture.registry.values, previousEnvironment);
});

test("setup after restoring effort retains the first baseline and teardown preserves later edits", t => {
  const fixture = prepare(t);
  setupAgy({ model: "gemini-4-neon", effort: "high", environmentOptions: fixture.environmentOptions });
  restoreClient("agy", { environmentOptions: fixture.environmentOptions });
  setupAgy({ model: "gemini-4-neon", effort: "xhigh", environmentOptions: fixture.environmentOptions });
  assert.equal(JSON.parse(fs.readFileSync(takeoverPath(fixture.file), "utf8")).original, previousSettings);
  const edited = { ...JSON.parse(fs.readFileSync(fixture.file, "utf8")), theme: "light" };
  fs.writeFileSync(fixture.file, JSON.stringify(edited));
  fixture.registry.values.GEMINI_API_KEY = "later-user-fixture-key";

  const result = detachAllClients({ environmentOptions: fixture.environmentOptions });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture.file, "utf8")), { ...JSON.parse(previousSettings), theme: "light" });
  assert.deepEqual(fixture.registry.values, { ...previousEnvironment, GEMINI_API_KEY: "later-user-fixture-key" });
});

test("agy restore journal failure leaves configuration and environment unchanged before any registry write", t => {
  const fixture = prepare(t);
  setupAgy({ model: "gemini-4-neon", effort: "high", environmentOptions: fixture.environmentOptions });
  const before = fixture.snapshot();
  const environment = { ...fixture.registry.values };
  const writes = fixture.registry.writes;
  const rename = fs.renameSync;
  let failOnce = true;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === takeoverPath(fixture.file) && failOnce) {
      failOnce = false;
      throw new Error("simulated restore journal failure");
    }
    return rename(from, to);
  });

  assert.throws(() => restoreClient("agy", { environmentOptions: fixture.environmentOptions }), /simulated restore journal failure/);
  assert.deepEqual(fixture.snapshot(), before);
  assert.deepEqual(fixture.registry.values, environment);
  assert.equal(fixture.registry.writes, writes);
});

test("restoreAllClients reports agy recovery failure while preserving its prior configuration", t => {
  const fixture = prepare(t);
  const before = fixture.snapshot();
  const environment = { ...fixture.registry.values };
  fixture.registry.failNextWrite = true;

  const result = restoreAllClients({ environmentOptions: fixture.environmentOptions });

  assert.equal(result.ok, false);
  assert.equal(result.results.agy.ok, false);
  assert.match(result.results.agy.error, /previous state was restored/);
  assert.ok(!JSON.stringify(result).includes("fixture-key"));
  assert.equal(result.results.codex.ok, true);
  assert.equal(result.results.claude.ok, true);
  assert.deepEqual(fixture.snapshot(), before);
  assert.deepEqual(fixture.registry.values, environment);
});

test("detachAllClients restores agy configuration and takeover state when environment teardown fails", t => {
  const fixture = prepare(t);
  const before = fixture.snapshot();
  const environment = { ...fixture.registry.values };
  fixture.registry.failNextWrite = true;

  const failed = detachAllClients({ environmentOptions: fixture.environmentOptions });

  assert.equal(failed.ok, false);
  assert.equal(failed.results.agy.ok, false);
  assert.match(failed.results.agy.error, /previous state was restored/);
  assert.ok(!JSON.stringify(failed).includes("fixture-key"));
  assert.deepEqual(fixture.snapshot(), before);
  assert.deepEqual(fixture.registry.values, environment);
  const retried = detachAllClients({ environmentOptions: fixture.environmentOptions });
  assert.equal(retried.ok, true);
  assert.equal(retried.results.agy.detached, true);
  assert.equal(fs.readFileSync(fixture.file, "utf8"), previousSettings);
  assert.equal(fs.existsSync(fixture.files[1]), false);
  assert.equal(fs.existsSync(fixture.files[2]), false);
  assert.deepEqual(fixture.registry.values, previousEnvironment);
});
