import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { cliEnv, configEnv, mkHome, repoRoot, runCli } from "./helpers.js";

test("key generate does not print the raw local key", () => {
  const { env } = configEnv("cli-test", { AERIAL_API_KEY: "" });
  const result = runCli(["key", "generate"], { env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /generated/);
  assert.match(result.stdout, /stored privately/);
  assert.doesNotMatch(result.stdout, /aerial_[A-Za-z0-9_-]+/);
});

test("key generate distinguishes a supplied key, reuse and replacement without printing values", () => {
  const home = mkHome("cli-key-feedback");
  const keyFile = path.join(home, "config", "api_key");
  const supplied = "aerial_test_cli_feedback";
  const generate = (key = "") => {
    const result = runCli(["key", "generate"], { home, extraEnv: { AERIAL_API_KEY: key } });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /aerial_[A-Za-z0-9_-]+/);
    return result.stdout;
  };
  const fromEnvironment = generate(supplied);
  assert.match(fromEnvironment, /AERIAL_API_KEY.*stored privately/);
  assert.doesNotMatch(fromEnvironment, /generated/);
  const reused = generate();
  assert.match(reused, /already configured/);
  assert.doesNotMatch(reused, /generated/);
  assert.equal(fs.readFileSync(keyFile, "utf8").trim(), supplied);

  fs.writeFileSync(keyFile, "");
  assert.match(generate(), /replacement.*stored privately/i);
  const replacement = fs.readFileSync(keyFile, "utf8").trim();
  assert.ok(replacement && replacement !== supplied);
});

test("blank or padded key overrides never replace the saved key or client configuration", () => {
  const home = mkHome("cli-invalid-key-override");
  const env = cliEnv(home, { AERIAL_API_KEY: "aerial_fixture_existing" });
  const initial = runCli(["key", "generate"], { env });
  assert.equal(initial.status, 0, initial.stderr);
  const keyFile = path.join(env.AERIAL_CONFIG_DIR, "api_key");
  const configFile = path.join(env.AERIAL_CONFIG_DIR, "config.json");
  const key = fs.readFileSync(keyFile);
  const config = fs.readFileSync(configFile);
  for (const [args, override] of [
    [["key", "generate"], "   "],
    [["key", "print"], " aerial_fixture_padded"],
    [["setup", "codex", "--configure-only", "--model", "demo"], "aerial_fixture_padded\t"]
  ]) {
    const result = runCli(args, { env: { ...env, AERIAL_API_KEY: override } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AERIAL_API_KEY.*whitespace/);
    assert.doesNotMatch(result.stdout + result.stderr, /aerial_fixture/);
    assert.ok(fs.readFileSync(keyFile).equals(key));
    assert.ok(fs.readFileSync(configFile).equals(config));
    assert.equal(fs.existsSync(path.join(home, ".codex")), false);
  }
});

test("setup codex configures command-backed auth without requiring AERIAL_API_KEY in the environment", () => {
  const home = mkHome("cli-codex-auth");
  const result = runCli(["setup", "codex", "--configure-only", "--model", "gpt-codex-test"], { home });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Configured Codex/);
  assert.doesNotMatch(result.stdout, /auth:/);
  const content = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.match(content, /\[model_providers\.aerial\.auth\]/);
  assert.match(content, /args = \[.*"key", "print" \]/);
  assert.match(content, /model = "gpt-codex-test"/);
  assert.doesNotMatch(content, /env_key = "AERIAL_API_KEY"/);
});

test("setup all is not a client setup command", () => {
  const home = mkHome("cli-setup-all-removed");
  const result = runCli(["setup", "all"], { home });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /aerial setup all has been removed/);
  assert.match(result.stderr, /aerial setup codex/);
  assert.match(result.stderr, /aerial setup claude/);
  assert.equal(fs.existsSync(path.join(home, ".codex", "config.toml")), false);
  assert.equal(fs.existsSync(path.join(home, ".claude", "settings.json")), false);
});

test("offline setup is explicit, concise, and does not print structured events by default", () => {
  const home = mkHome("offline-guidance");
  const result = runCli(["setup", "codex", "--configure-only", "--model", "gpt-offline"], { home, extraEnv: { AERIAL_GITHUB_TOKEN: "" } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /not verified: configuration saved only/);
  assert.match(result.stdout, /rerun aerial setup codex/);
  assert.doesNotMatch(result.stdout, /client config:|aerial defaultEffort|auth:/);
  assert.equal(result.stderr, "");
  const missingModel = runCli(["setup", "claude", "--configure-only"], { home });
  assert.equal(missingModel.status, 1);
  assert.match(missingModel.stderr, /requires --model/);
  assert.equal(fs.existsSync(path.join(home, ".claude", "settings.json")), false);
});

test("setup codex --effort without a value exits 1 with a helpful message", () => {
  const home = mkHome("cli-effort-missing");
  const result = runCli(["setup", "codex", "--configure-only", "--model", "gpt-codex-test", "--effort"], { home });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /--effort requires a value/);
  assert.equal(fs.existsSync(path.join(home, ".codex", "config.toml")), false);
});

test("setup codex --effort turbo (invalid) exits 1 before writing config", () => {
  const home = mkHome("cli-effort-invalid");
  const result = runCli(["setup", "codex", "--configure-only", "--model", "gpt-codex-test", "--effort", "turbo"], { home });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid --effort/);
  assert.equal(fs.existsSync(path.join(home, ".codex", "config.toml")), false);
});

test("setup codex and setup claude keep separate model choices", () => {
  const home = mkHome("cli-separate-models");
  const env = cliEnv(home);
  const codexResult = runCli(["setup", "codex", "--configure-only", "--model", "gpt-codex-test"], { env });
  const claudeResult = runCli(["setup", "claude", "--configure-only", "--model", "claude-messages-test"], { env });

  assert.equal(codexResult.status, 0, codexResult.stderr);
  assert.equal(claudeResult.status, 0, claudeResult.stderr);
  const codex = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  const claude = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
  assert.match(codex, /model = "gpt-codex-test"/);
  assert.equal(claude.model, "claude-messages-test");
  assert.match(claude.apiKeyHelper, /key" "print"/);
  assert.doesNotMatch(claude.apiKeyHelper, /^aerial key print$/);
});

test("per-process prompt cache overrides do not replace saved settings on unrelated writes", () => {
  const home = mkHome("cli-cache-overrides");
  const env = cliEnv(home, { AERIAL_PROMPT_CACHE_KEY: "temporary", AERIAL_PROMPT_CACHE_RETENTION: "off" });
  const file = path.join(env.AERIAL_CONFIG_DIR, "config.json");
  fs.mkdirSync(env.AERIAL_CONFIG_DIR);
  fs.writeFileSync(file, JSON.stringify({ promptCacheKey: "saved", promptCacheRetention: "24h" }));
  const run = args => {
    const result = runCli(args, { env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const effective = JSON.parse(run(["config"]));
  assert.equal(effective.promptCacheKey, "temporary");
  assert.equal(effective.promptCacheRetention, "off");
  for (const args of [["config", "set", "port", "18182"], ["key", "generate"],
    ["setup", "claude", "--configure-only", "--model", "claude-opus-4.7", "--effort", "high"]]) {
    run(args);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.promptCacheKey, "saved", args.join(" "));
    assert.equal(saved.promptCacheRetention, "24h");
  }
  run(["config", "set", "promptCacheKey", "new-value"]);
  const persisted = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(persisted.promptCacheKey, "new-value");
  assert.equal(persisted.promptCacheRetention, "24h");
  assert.equal(persisted.port, 18182);
  assert.equal(persisted.defaultEffort, "high");
  assert.equal(JSON.parse(run(["config"])).promptCacheKey, "temporary");
});

test("config set logLevel explains that the saved value does not filter events", () => {
  const home = mkHome("cli-log-level");
  const options = { home, extraEnv: { AERIAL_DEBUG: "", AERIAL_LOG_FILE: "" } };
  const set = runCli(["config", "set", "logLevel", "off"], options);
  assert.equal(set.status, 0, set.stderr);
  assert.equal(set.stdout, "");
  assert.match(set.stderr, /logLevel.*does not filter.*AERIAL_DEBUG=1.*AERIAL_LOG_FILE/);
  const other = runCli(["config", "set", "port", "18182"], options);
  assert.equal(other.status, 0, other.stderr);
  assert.equal(other.stderr, "");
  const read = runCli(["config"], options);
  assert.equal(read.status, 0, read.stderr);
  assert.equal(read.stderr, "");
  assert.equal(JSON.parse(read.stdout).logLevel, "off");
});

test("config set defaultEffort accepts native Claude effort values", () => {
  const { env: baseEnv } = configEnv("cli-effort-config");
  runCli(["key", "generate"], { env: baseEnv });

  const setHigh = runCli(["config", "set", "defaultEffort", "high"], { env: baseEnv });
  assert.equal(setHigh.status, 0, setHigh.stderr);
  const showHigh = runCli(["config"], { env: baseEnv });
  assert.match(showHigh.stdout, /"defaultEffort":\s*"high"/);

  const setMax = runCli(["config", "set", "defaultEffort", "max"], { env: baseEnv });
  assert.equal(setMax.status, 0, setMax.stderr);
  const showMax = runCli(["config"], { env: baseEnv });
  assert.match(showMax.stdout, /"defaultEffort":\s*"max"/);
});

test("config set defaultEffort rejects invalid values", () => {
  const { env: baseEnv } = configEnv("cli-effort-config-bad");
  runCli(["key", "generate"], { env: baseEnv });

  const result = runCli(["config", "set", "defaultEffort", "turbo"], { env: baseEnv });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid --effort/);
});

test("invalid Aerial configuration is never replaced by an ordinary CLI command", () => {
  const home = mkHome("cli-config-preserve");
  const env = cliEnv(home);
  fs.mkdirSync(env.AERIAL_CONFIG_DIR);
  const file = path.join(env.AERIAL_CONFIG_DIR, "config.json");
  const commands = [["config"], ["config", "set", "port", "18182"], ["key", "generate"], ["setup", "codex", "--configure-only", "--model", "demo"]];
  for (const content of ['{"defaultModel":"unfinished",', "[]", "null"]) {
    fs.writeFileSync(file, content);
    for (const args of commands) {
      const result = runCli(args, { env });
      assert.equal(result.status, 1, args.join(" "));
      assert.match(result.stderr, /config\.json.*aerial config reset/);
      assert.equal(fs.readFileSync(file, "utf8"), content);
      assert.deepEqual(fs.readdirSync(env.AERIAL_CONFIG_DIR), ["config.json"]);
      assert.equal(fs.existsSync(path.join(home, ".codex", "config.toml")), false);
    }
  }
});

test("config reset repairs an invalid config.json", () => {
  const { configDir, env } = configEnv("cli-config-reset");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "config.json"), "{bad json", "utf8");
  const result = runCli(["config", "reset"], { env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reset Aerial config/);
  const config = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 18181);
});

test("legacy proxy settings stop configuration use without exposing credentials or modifying the file", () => {
  const { configDir, env } = configEnv("cli-config-redaction");
  const endpoint = "http://review-user:review-password@127.0.0.1:8080";
  const file = path.join(configDir, "config.json");
  const original = JSON.stringify({ upstreamProxyMode: "auto", upstreamProxyEndpoint: endpoint, upstreamProxySource: `manual (${endpoint})` });
  fs.writeFileSync(file, original);
  const result = runCli(["config"], { env });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /review-user|review-password/);
  assert.match(result.stderr, /Before using a direct connection/);
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

test("config set validates port before writing", () => {
  const { configDir, env: baseEnv } = configEnv("cli-port-config");
  const valid = runCli(["config", "set", "port", "18182"], { env: baseEnv });
  assert.equal(valid.status, 0, valid.stderr);
  let config = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
  assert.equal(config.port, 18182);

  const invalid = runCli(["config", "set", "port", "NaN"], { env: baseEnv });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /port must be an integer/);
  config = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
  assert.equal(config.port, 18182);
});

test("config set host only accepts loopback hosts", () => {
  const { configDir, env: baseEnv } = configEnv("cli-host-config");
  const valid = runCli(["config", "set", "host", "localhost"], { env: baseEnv });
  assert.equal(valid.status, 0, valid.stderr);
  let config = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
  assert.equal(config.host, "localhost");

  const invalid = runCli(["config", "set", "host", "0.0.0.0"], { env: baseEnv });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /host must be a loopback address/);
  config = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
  assert.equal(config.host, "localhost");
});

test("setup codex prints the full completion summary block", () => {
  const home = mkHome("cli-codex-summary");
  const result = runCli(["setup", "codex", "--configure-only", "--model", "gpt-summary", "--effort", "high", "--verbose"], { home });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Configured Codex/);
  assert.match(result.stdout, /cli: Codex/);
  assert.match(result.stdout, /model: gpt-summary/);
  assert.match(result.stdout, /effort: high/);
  assert.match(result.stdout, /proxy: http:\/\/127\.0\.0\.1:18181\/v1/);
  assert.match(result.stdout, /config: .*\.codex.*config\.toml/);
  assert.match(result.stdout, /aerial config: /);
  assert.match(result.stdout, /aerial defaultEffort: medium/);
  assert.match(result.stdout, /backup: none/);
  assert.match(result.stdout, /auth: command-backed local Aerial key/);
  assert.match(result.stdout, /next: Start Aerial/);
});

test("setup claude prints the full completion summary and writes effortLevel", () => {
  const home = mkHome("cli-claude-summary");
  const result = runCli(["setup", "claude", "--configure-only", "--model", "claude-opus-4.7", "--effort", "low", "--verbose"], { home });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Configured Claude Code/);
  assert.match(result.stdout, /cli: Claude Code/);
  assert.match(result.stdout, /model: claude-opus-4\.7/);
  assert.match(result.stdout, /effort: low/);
  assert.match(result.stdout, /proxy: http:\/\/127\.0\.0\.1:18181/);
  assert.match(result.stdout, /config: .*\.claude.*settings\.json/);
  assert.match(result.stdout, /aerial config: /);
  assert.match(result.stdout, /aerial defaultEffort: low/);
  assert.match(result.stdout, /auth: apiKeyHelper local Aerial key/);
  assert.match(result.stdout, /not verified: configuration saved only/);
  const settings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
  assert.equal(settings.effortLevel, "low");
  assert.equal(settings.effort, undefined);
});

test("setup status --json includes additive effort field on codex and claude", () => {
  const home = mkHome("cli-status-effort");
  const baseEnv = cliEnv(home);
  runCli(["setup", "codex", "--configure-only", "--model", "gpt-x", "--effort", "xhigh"], { env: baseEnv });
  const result = runCli(["setup", "status", "--json"], { env: baseEnv });
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.schema, "aerial.setup-status.v1");
  assert.equal(status.clients.codex.effort, "xhigh");
  assert.equal(status.clients.claude.effort, "missing");
});

test("setup status text shows effort=missing when no client has effort", () => {
  const home = mkHome("cli-status-missing");
  const baseEnv = cliEnv(home);
  runCli(["key", "generate"], { env: baseEnv });
  const result = runCli(["setup", "status"], { env: baseEnv });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /codex.*effort=missing/);
  assert.match(result.stdout, /claude.*effort=missing/);
});

test("aerial --help lists separate Codex and Claude effort vocabularies", () => {
  const result = runCli(["--help"], { env: { ...process.env, AERIAL_API_KEY: "" }, cwd: repoRoot });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /setup codex.*--effort <minimal\|low\|medium\|high\|xhigh\|max\|ultra>/);
  assert.match(result.stdout, /setup claude.*--effort <low\|medium\|high\|xhigh\|max\|ultracode>/);
  assert.match(result.stdout, /setup agy.*Windows only/);
  assert.doesNotMatch(result.stdout, /aerial proxy status/);
  assert.match(result.stdout, /aerial update \[--check\]/);
});

test("update and upgrade expose help and reject unknown options before contacting npm", () => {
  for (const command of ["update", "upgrade"]) {
    const help = runCli([command, "--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: aerial update/);
    assert.match(help.stdout, /--check/);
    const invalid = runCli([command, "--chekc"]);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Usage: aerial update/);
  }
});
