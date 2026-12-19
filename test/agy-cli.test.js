import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { runAgyModels } from "../test-support/agy-presets.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aerial-agy-cli-"));
Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: "", CLAUDE_CONFIG_DIR: "",
  AERIAL_CONFIG_DIR: path.join(home, "aerial"), AERIAL_API_KEY: "aerial_agy_cli_fixture_key", AERIAL_GITHUB_TOKEN: "github-agy-test" });
const { validateCliArgs } = await import("../src/cli/args.js");
const { runSetupCli: setupCli } = await import("../src/cli/commands/setup.js");
const runSetupCli = (target, args, options) => setupCli(target, args, { runAgyModels, ...options });
const { verifySetupReadiness } = await import("../src/cli/setup-readiness.js");
const { createServer } = await import("../src/proxy/server.js");
const { loadConfig, saveConfig } = await import("../src/shared/config.js");
const { agySettingsFile } = await import("../src/shared/paths.js");
const { agyStatus } = await import("../src/setup/agy.js");
const { modelsForRoute } = await import("../src/proxy/models.js");
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const models = [
  { id: "gemini-4-carbon", supported_endpoints: ["/chat/completions"], capabilities: { supports: { reasoning_effort: ["medium", "high", "xhigh"] } } },
  { id: "gemini-cloud-only", supported_endpoints: ["/chat/completions"], capabilities: { supports: { reasoning_effort: ["high"] } } },
  { id: "gemini-4-neon", supported_endpoints: ["/chat/completions"], capabilities: { supports: { reasoning_effort: ["low", "medium", "high"] }, limits: { max_context_window_tokens: 100000 } } },
  { id: "gpt-test", supported_endpoints: ["/chat/completions"] }
];

function environmentStore() {
  let values = { GEMINI_API_KEY: "original-key", GOOGLE_GEMINI_BASE_URL: "https://original.invalid" };
  let writes = 0;
  const options = { platform: "win32", run(file, args, options) {
    if (options.input !== undefined) { values = JSON.parse(options.input); writes++; }
    return { status: 0, stdout: JSON.stringify(values), stderr: "" };
  } };
  return { options, values: () => ({ ...values }), writes: () => writes };
}

test.afterEach(() => { globalThis.fetch = originalFetch; console.log = originalLog; });

test("agy setup args support model, effort, offline and verbose options", () => {
  assert.deepEqual(validateCliArgs(["setup", "agy"]), { help: false });
  assert.deepEqual(validateCliArgs(["setup", "agy", "--model", "gemini-4-neon", "--configure-only", "--verbose"]), { help: false });
  assert.deepEqual(validateCliArgs(["setup", "restore", "agy", "--latest"]), { help: false });
  assert.deepEqual(validateCliArgs(["setup", "agy", "--effort", "high"]), { help: false });
  assert.throws(() => validateCliArgs(["setup", "agy", "--effort"]), /requires a value/);
});

test("agy model selection includes only Gemini chat models", () => {
  const choices = modelsForRoute([
    ...models.map(model => ({ ...model, aerial: { routes: ["chat"] } })),
    { id: "gemini-no-chat", aerial: { routes: ["responses"] } }
  ], "gemini");
  assert.deepEqual(choices.map(model => model.id), ["gemini-4-carbon", "gemini-cloud-only", "gemini-4-neon"]);
});

test("agy setup verifies the authenticated native route before changing configuration or user environment", async t => {
  const file = agySettingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = '{"model":"previous","colorScheme":"light"}\n';
  fs.writeFileSync(file, before);
  const store = environmentStore();
  let status = 403;
  let calls = 0;
  const requestedEfforts = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("http://127.0.0.1")) return originalFetch(url, init);
    if (String(url).includes("copilot_internal")) return Response.json({ token: "agy-readiness-token" });
    if (String(url).endsWith("/models")) return Response.json({ data: models });
    calls++;
    requestedEfforts.push(JSON.parse(Buffer.from(init.body).toString()).reasoning_effort);
    return status === 403 ? Response.json({ error: "denied" }, { status })
      : Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] });
  };
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  saveConfig({ ...loadConfig(), port: server.address().port });
  const lines = [];
  console.log = (...args) => lines.push(args.join(" "));
  await assert.rejects(() => runSetupCli("agy", ["--model", "gemini-4-neon"], { environmentOptions: store.options }), /Client configuration was not changed|client configuration was not changed/);
  assert.equal(calls, 1);
  assert.equal(store.writes(), 0);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  status = 200;
  await runSetupCli("agy", ["--effort", "high"], { environmentOptions: store.options });
  assert.equal(calls, 2);
  assert.deepEqual(requestedEfforts, ["medium", "high"]);
  assert.equal(store.values().GOOGLE_GEMINI_BASE_URL, `http://127.0.0.1:${server.address().port}`);
  assert.equal(store.values().GEMINI_API_KEY, process.env.AERIAL_API_KEY);
  const result = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(result.modelProvider, "gemini");
  assert.equal(result.model, "Gemini 4 Carbon (High)");
  assert.equal(result.colorScheme, "light");
  assert.equal(result.customModelsConfig, undefined);
  const output = lines.join("\n");
  assert.match(output, /gemini-4-carbon/);
  assert.match(output, /gemini-4-neon/);
  assert.doesNotMatch(output, /gemini-(cloud-only|local-only)/);
  assert.match(output, /Configured Antigravity CLI/);
  assert.match(output, /verified:.*gemini/);
  assert.match(output, /run agy directly/);
  assert.ok(!output.includes(process.env.AERIAL_API_KEY));
  const client = agyStatus({ environmentOptions: store.options });
  assert.equal(client.state, "aerial");
  assert.equal(client.model, "gemini-4-carbon");
  assert.equal(client.effort, "high");
  assert.equal(client.restartRequired, true);
  await runSetupCli("restore", ["agy", "--latest"], { environmentOptions: store.options });
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(store.values().GEMINI_API_KEY, "original-key");
  assert.equal(store.values().GOOGLE_GEMINI_BASE_URL, "https://original.invalid");
});

test("agy setup rejects unsupported effort before inference or settings changes", async () => {
  const file = agySettingsFile();
  const before = fs.readFileSync(file, "utf8");
  const store = environmentStore();
  globalThis.fetch = async (url) => {
    if (String(url).includes("copilot_internal")) return Response.json({ token: "agy-readiness-token" });
    assert.ok(String(url).endsWith("/models"), "unsupported effort must not make an inference request");
    return Response.json({ data: models });
  };
  console.log = () => {};
  await assert.rejects(() => runSetupCli("agy", ["--model", "gemini-4-carbon", "--effort", "xhigh"], { environmentOptions: store.options }), /does not support.*xhigh/);
  await assert.rejects(() => runSetupCli("agy", ["--model", "gemini-local-only"], { environmentOptions: store.options }), /no compatible/i);
  await assert.rejects(() => runSetupCli("agy", ["--model", "gemini-4-neon", "--effort", "xhigh"], { environmentOptions: store.options }), /does not support.*xhigh/);
  await assert.rejects(() => runSetupCli("agy", ["--model", "gemini-4-neon", "--effort", "max", "--configure-only"], { environmentOptions: store.options }), /Invalid --effort/);
  assert.equal(store.writes(), 0);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("agy configure-only persists an explicit xhigh choice", async () => {
  const store = environmentStore();
  globalThis.fetch = async () => assert.fail("configure-only must not contact a server");
  console.log = () => {};
  await runSetupCli("agy", ["--model", "gemini-4-neon", "--effort", "xhigh", "--configure-only"], { environmentOptions: store.options });
  assert.equal(JSON.parse(fs.readFileSync(agySettingsFile(), "utf8")).model, "Gemini 4 Neon (XHigh)");
  assert.equal(agyStatus({ environmentOptions: store.options }).effort, "xhigh");
});

const geminiReply = parts => ({ content: { role: "model", parts }, finishReason: "STOP" });
for (const [reason, body] of Object.entries({
  missing: {},
  empty: { candidates: [] },
  blocked: { candidates: [{ content: { role: "model", parts: [] }, finishReason: "SAFETY" }] },
  nullCandidate: { candidates: [null] },
  invalidParts: { candidates: [geminiReply({})] },
  nullPart: { candidates: [geminiReply([null])] },
  blank: { candidates: [geminiReply([{ text: "  " }])] },
  cancelled: { status: "cancelled", candidates: [geminiReply([{ text: "OK" }])] }
})) {
  test(`Gemini readiness reports an invalid API response for ${reason} replies`, async () => {
    const fetchImpl = async url => String(url).endsWith("/health") ? Response.json({ service: "aerial", ok: true }) : Response.json(body);
    await assert.rejects(() => verifySetupReadiness({ route: "gemini", model: "gemini-4-neon", fetchImpl, run: () => ({ status: 0, stdout: "local-key" }) }), /invalid API response.*Client configuration was not changed/);
  });
}

test("agy setup does not touch Copilot or settings if native listing fails or yields no presets", async () => {
  const file = agySettingsFile();
  const before = fs.readFileSync(file, "utf8");
  const store = environmentStore();
  globalThis.fetch = () => assert.fail("must list native presets before contacting Copilot");
  for (const result of [{ status: null, stderr: "private error" }, { status: 0, stdout: "unrecognized format" }]) {
    const runAgyModels = (command, args, options) => {
      assert.equal(command, "agy");
      assert.deepEqual(args, ["--settings", '{"modelProvider":"gemini"}', "models"]);
      assert.equal(options.env.GOOGLE_GEMINI_BASE_URL, "http://127.0.0.1:1");
      return result;
    };
    await assert.rejects(() => runSetupCli("agy", [], { environmentOptions: store.options, runAgyModels }), /native Gemini presets|compatible Gemini reasoning presets/);
  }
  assert.equal(store.writes(), 0);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});
