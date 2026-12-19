import test from "node:test";

process.env.CODEX_HOME = "";
process.env.CLAUDE_CONFIG_DIR = "";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

process.env.AERIAL_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "aerial-doctor-test-"));
process.env.AERIAL_API_KEY = "aerial_test_key";

const { doctor, renderDoctorText, renderRepairCommand } = await import("../src/cli/doctor.js");

function makeSetup({
  apiKeyExists = true,
  githubSource = "file",
  codexState = "aerial",
  claudeState = "missing"
} = {}) {
  return {
    schema: "aerial.setup-status.v1",
    platform: "win32",
    config: { host: "127.0.0.1", port: 18181 },
    auth: {
      api_key: { file: "api_key", exists: apiKeyExists },
      github_token: { file: "github_token", exists: githubSource !== "missing", source: githubSource }
    },
    clients: {
      codex: { target: "codex", state: codexState, file: "codex.toml" },
      claude: { target: "claude", state: claudeState, file: "claude.json" }
    }
  };
}

function makeService({
  supported = true,
  platform = "win32",
  installed = false,
  loaded = false,
  healthAerial = false,
  portConflict = false,
  conflictReason,
  wrapperStale = false,
  staleReasons = []
} = {}) {
  return {
    schema: "aerial.service-status.v1",
    platform,
    supported,
    config: { host: "127.0.0.1", port: 18181 },
    service: {
      installed,
      loaded,
      summary: loaded ? "loaded" : (installed ? "installed" : "absent"),
      wrapper: { stale: wrapperStale, staleReasons }
    },
    health: { aerial: healthAerial, port: 18181, portConflict, conflictReason },
    logs: { source: "next-install-default" }
  };
}

test("doctor accepts an agy-only client and repairs its persisted environment drift", async () => {
  const setup = makeSetup({ codexState: "missing", claudeState: "missing" });
  setup.clients.agy = { target: "agy", state: "aerial", file: "agy.json" };
  const service = makeService({ installed: true, loaded: true, healthAerial: true });
  const ready = await doctor({ setup, service });
  assert.equal(ready.ok, true);
  assert.match(ready.checks.find(check => check.id === "clients.aerial_client").message, /agy/);
  setup.clients.agy.state = "aerial-drift";
  const drift = await doctor({ setup, service });
  assert.deepEqual(drift.checks.find(check => check.id === "clients.aerial_client").repair, { command: "aerial", args: ["setup", "agy"] });
});

for (const platform of ["linux", "darwin"]) {
  test(`doctor and status on ${platform} only recommend supported setup commands`, async () => {
    const setup = makeSetup({ apiKeyExists: false, codexState: "missing" });
    setup.platform = platform;
    setup.clients.grok = { target: "grok", state: "missing" };
    const service = makeService({ platform, supported: platform !== "linux" });
    for (const state of ["missing", "not-aerial", "aerial-drift"]) {
      setup.clients.agy = { target: "agy", state };
      const report = await doctor({ setup, service });
      assert.equal(report.status.setup.clients.agy.state, state);
      for (const id of ["auth.api_key", "clients.aerial_client"]) {
        const check = report.checks.find(item => item.id === id);
        assert.deepEqual(check.repairs?.map(renderRepairCommand), ["aerial setup codex", "aerial setup claude", "aerial setup grok"]);
      }
      assert.doesNotMatch(renderDoctorText(report), /aerial setup agy/);
      assert.doesNotMatch(report.status.nextSteps.join("\n"), /aerial setup agy/);
    }
  });
}

test("empty config: api_key + github_token + client all fail with repair commands", async () => {
  const report = await doctor({
    setup: makeSetup({ apiKeyExists: false, githubSource: "missing", codexState: "missing", claudeState: "missing" }),
    service: makeService({ installed: false, loaded: false, healthAerial: false })
  });
  assert.equal(report.schema, "aerial.doctor.v1");
  assert.equal(report.ok, false);
  const apiKey = report.checks.find((c) => c.id === "auth.api_key");
  assert.equal(apiKey.severity, "fail");
  assert.deepEqual(apiKey.repairs, [{ command: "aerial", args: ["setup", "codex"] }, { command: "aerial", args: ["setup", "claude"] }]);
  const gh = report.checks.find((c) => c.id === "auth.github_token");
  assert.equal(gh.severity, "fail");
  assert.deepEqual(gh.repair, { command: "aerial", args: ["login"] });
  const client = report.checks.find((c) => c.id === "clients.aerial_client");
  assert.equal(client.severity, "fail");
  assert.deepEqual(client.repairs, apiKey.repairs);
});

test("env-only github token: warn, not fail; ok remains true if nothing else fails", async () => {
  const report = await doctor({
    setup: makeSetup({ githubSource: "env" }),
    service: makeService({ installed: true, loaded: true, healthAerial: true })
  });
  const gh = report.checks.find((c) => c.id === "auth.github_token");
  assert.equal(gh.severity, "warn");
  assert.equal(gh.ok, true);
  assert.match(gh.message, /AERIAL_GITHUB_TOKEN/);
  assert.equal(report.ok, true);
});

test("no aerial client: fail with setup repair", async () => {
  const report = await doctor({
    setup: makeSetup({ codexState: "missing", claudeState: "missing" }),
    service: makeService({ installed: true, loaded: true, healthAerial: true })
  });
  const client = report.checks.find((c) => c.id === "clients.aerial_client");
  assert.equal(client.severity, "fail");
  assert.equal(report.ok, false);
});

test("gateway doctor omits coding-client checks but still diagnoses a missing key", async () => {
  const service = makeService({ installed: true, loaded: true, healthAerial: true });
  const report = await doctor({ setup: makeSetup({ codexState: "missing" }), service, gateway: true });
  assert.equal(report.ok, true);
  assert.equal(report.status.clientReady, false);
  assert.ok(!report.checks.some(check => check.id.startsWith("clients.")));
  const missing = await doctor({ setup: makeSetup({ apiKeyExists: false }), service, gateway: true });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.checks.find(check => check.id === "auth.api_key").repair.args, ["key", "generate"]);
});

test("wrapper stale: warn with service install repair, ok stays true", async () => {
  const report = await doctor({
    setup: makeSetup(),
    service: makeService({
      installed: true, loaded: true, healthAerial: true,
      wrapperStale: true, staleReasons: ["WRAPPER_NODE_MISSING"]
    })
  });
  const stale = report.checks.find((c) => c.id === "service.wrapper_stale");
  assert.ok(stale, "wrapper_stale check must be present when service.wrapper.stale is true");
  assert.equal(stale.severity, "warn");
  assert.equal(stale.ok, true);
  assert.deepEqual(stale.repair, { command: "aerial", args: ["service", "install"] });
  assert.match(stale.message, /WRAPPER_NODE_MISSING/);
  assert.equal(report.ok, true);
});

test("doctor JSON schema: top-level shape and check[].repair structure", async () => {
  const report = await doctor({
    setup: makeSetup({ apiKeyExists: false }),
    service: makeService({ installed: false, loaded: false, healthAerial: false })
  });
  assert.equal(report.schema, "aerial.doctor.v1");
  assert.equal(typeof report.ok, "boolean");
  assert.equal(typeof report.summary, "string");
  assert.ok(Array.isArray(report.checks));
  assert.equal(typeof report.status, "object");
  assert.equal(typeof report.status.schema, "string");
  for (const c of report.checks) {
    assert.equal(typeof c.id, "string");
    assert.equal(typeof c.ok, "boolean");
    assert.ok(["fail", "warn", "info"].includes(c.severity));
    assert.equal(typeof c.message, "string");
    if (c.repair) {
      assert.equal(typeof c.repair.command, "string");
      assert.ok(Array.isArray(c.repair.args));
      for (const a of c.repair.args) assert.equal(typeof a, "string");
    }
  }
});

test("renderDoctorText groups fail/warn/info and renders repair commands", async () => {
  const report = await doctor({
    setup: makeSetup({ apiKeyExists: false, githubSource: "env" }),
    service: makeService({ installed: true, loaded: true, healthAerial: true })
  });
  const text = renderDoctorText(report);
  assert.match(text, /Failures:/);
  assert.match(text, /Warnings:/);
  assert.match(text, /Info:/);
  assert.match(text, /-> run: aerial setup codex/);
  assert.match(text, /-> run: aerial login/);
});

test("renderRepairCommand handles missing or malformed repair gracefully", () => {
  assert.equal(renderRepairCommand(undefined), "");
  assert.equal(renderRepairCommand(null), "");
  assert.equal(renderRepairCommand({ command: "aerial", args: ["doctor"] }), "aerial doctor");
  assert.equal(renderRepairCommand({ command: "aerial" }), "aerial");
});

test("doctor reports a stopped Linux proxy as a health failure with foreground repair", async () => {
  const report = await doctor({
    setup: makeSetup(),
    service: makeService({ supported: false, platform: "linux" })
  });
  assert.equal(report.status.ok, false);
  const failures = report.checks.filter((c) => c.severity === "fail");
  assert.equal(failures.length, 1);
  assert.equal(report.ok, false);
  assert.deepEqual(failures[0].repair, { command: "aerial", args: ["start"] });
});

test("doctor accepts healthy Linux foreground mode without suggesting an unsupported service install", async () => {
  const report = await doctor({ setup: makeSetup(), service: makeService({ supported: false, platform: "linux", healthAerial: true }) });
  assert.equal(report.ok, true);
  assert.doesNotMatch(renderDoctorText(report), /aerial service install/);
});

test("doctor repairs Claude users with the Claude setup command", async () => {
  const report = await doctor({
    setup: makeSetup({ apiKeyExists: false, codexState: "missing", claudeState: "aerial-drift" }),
    service: makeService({ healthAerial: true })
  });
  for (const id of ["auth.api_key", "clients.aerial_client"]) {
    assert.deepEqual(report.checks.find(c => c.id === id).repair, { command: "aerial", args: ["setup", "claude"] });
  }
  assert.doesNotMatch(renderDoctorText(report), /setup codex/);
});

test("doctor explains a running service with failed health and retains manager errors", async () => {
  const service = makeService({ installed: true, loaded: true, healthAerial: false });
  const report = await doctor({ setup: makeSetup(), service });
  assert.deepEqual(report.checks.find(c => c.id === "service.health").repair, { command: "aerial", args: ["service", "restart"] });
  assert.ok(report.status.nextSteps.some(s => s.includes("service restart")));
  service.service = { reason: "status_query_failed", error: "Permission denied" };
  const unknown = await doctor({ setup: makeSetup(), service });
  assert.equal(unknown.ok, false);
  assert.match(renderDoctorText(unknown), /Permission denied/);
});

test("invalid config.json is reported as a structured doctor failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aerial-doctor-bad-config-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aerial-doctor-bad-home-"));
  const restoreConfigDir = process.env.AERIAL_CONFIG_DIR;
  const restoreHome = process.env.HOME;
  const restoreUserprofile = process.env.USERPROFILE;
  process.env.AERIAL_CONFIG_DIR = dir;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  fs.writeFileSync(path.join(dir, "config.json"), "{bad json", "utf8");
  try {
    const report = await doctor({
      service: makeService({ installed: false, loaded: false, healthAerial: false })
    });
    const check = report.checks.find((c) => c.id === "config.file");
    assert.ok(check, "expected config.file check");
    assert.equal(check.severity, "fail");
    assert.equal(check.ok, false);
    assert.deepEqual(check.repair, { command: "aerial", args: ["config", "reset"] });
    assert.match(renderDoctorText(report), /aerial config reset/);
  } finally {
    if (restoreConfigDir === undefined) delete process.env.AERIAL_CONFIG_DIR;
    else process.env.AERIAL_CONFIG_DIR = restoreConfigDir;
    if (restoreHome === undefined) delete process.env.HOME;
    else process.env.HOME = restoreHome;
    if (restoreUserprofile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = restoreUserprofile;
  }
});
