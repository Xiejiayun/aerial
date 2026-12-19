import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:net";
import { validateCliArgs } from "../src/cli/args.js";
import { spawnSync } from "node:child_process";
import { cliEnv, cliPath, mkHome, runCli } from "./helpers.js";

test("lightweight commands run without loading transport or TOML packages", () => {
  const home = mkHome("lightweight");
  const loader = 'export function resolve(name, context, next) { if (["undici", "smol-toml", "toml-eslint-parser"].includes(name)) throw Error("heavy import: " + name); return next(name, context); }';
  const preload = 'import { register } from "node:module"; register(' + JSON.stringify('data:text/javascript,' + encodeURIComponent(loader)) + ');';
  for (const command of [["--help"], ["--version"], ["key", "print"]]) {
    const result = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload), cliPath, "--config-dir", home, ...command], { encoding: "utf8", env: { ...process.env, AERIAL_API_KEY: "", AERIAL_UPSTREAM_PROXY: "" } });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.trim());
  }
});

test("help on every mutating command exits without touching configuration", () => {
  const home = mkHome("help-no-side-effects");
  const dir = path.join(home, "config");
  fs.mkdirSync(dir);
  const file = path.join(dir, "config.json");
  const original = '{"port":19999}\n';
  fs.writeFileSync(file, original);
  for (const command of [
    ["config", "reset"], ["config", "set", "port", "18181"],
    ["setup", "codex"], ["setup", "claude"], ["setup", "agy"], ["setup", "restore", "all", "--latest"],
    ["teardown"], ["service", "install"], ["service", "start"],
    ["service", "stop"], ["service", "restart"], ["service", "uninstall"],
    ["key", "generate"], ["key", "print"], ["login", "--force"],
    ["start"], ["update"], ["upgrade"]
  ]) {
    const result = runCli([...command, "--help"], { home });
    assert.equal(result.status, 0, `${command.join(" ")}: ${result.stderr}`);
    assert.match(result.stdout, /Usage:/);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.deepEqual(fs.readdirSync(home), ["config"]);
    assert.deepEqual(fs.readdirSync(dir), ["config.json"]);
  }
});

test("invalid options, extra arguments and missing values fail before dispatch", () => {
  for (const args of [
    ["teardown", "--latest"], ["config", "reset", "extra"], ["config", "oops"],
    ["service", "uninstall", "--wat"], ["setup", "codex", "--modle", "gpt-test"],
    ["start", "--host"], ["start", "--port", "--json"],
    ["setup", "claude", "--effort"], ["login", "--force", "--force"],
    ["status", "extra"], ["key", "print", "extra"], ["update", "--check", "--check"], ["upgrade", "--unknown"]
  ]) assert.throws(() => validateCliArgs(args), Error, args.join(" "));
  assert.deepEqual(validateCliArgs(["service", "uninstall", "-h"]), { help: true });
  assert.deepEqual(validateCliArgs(["setup", "restore", "all", "--latest"]), { help: false });
  assert.throws(() => validateCliArgs(["proxy", "--json"]), /Unknown command/);
  for (const command of ["status", "doctor"]) assert.deepEqual(validateCliArgs([command, "--gateway", "--json"]), { help: false });
  assert.deepEqual(validateCliArgs(["update", "--check"]), { help: false });
  assert.deepEqual(validateCliArgs(["upgrade"]), { help: false });
});

test("start reports an occupied loopback port without an uncaught exception", async context => {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  context.after(() => new Promise(resolve => listener.close(resolve)));
  const port = String(listener.address().port);
  const result = spawnSync(process.execPath, [cliPath, "start", "--host", "127.0.0.1", "--port", port], {
    env: cliEnv(mkHome("start-occupied")), encoding: "utf8", timeout: 15000, windowsHide: true
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`127.0.0.1:${port}`));
  assert.match(result.stderr, /EADDRINUSE.*aerial start --port/);
  assert.doesNotMatch(result.stderr, /Unhandled 'error' event|\n\s+at |server_start/);
  assert.equal(listener.listening, true);
});

test("invalid start bind arguments do not create credentials or start a server", () => {
  for (const options of [["--port", "invalid"], ["--host", "0.0.0.0"]]) {
    const home = mkHome("invalid-start");
    const result = runCli(["start", ...options], { home });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /must be/);
    assert.equal(fs.existsSync(path.join(home, "config", "api_key")), false);
  }
});
