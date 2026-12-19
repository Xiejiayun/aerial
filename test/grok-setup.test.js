import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { cliEnv, mkHome } from "./helpers.js";
import { runSetupCli } from "../src/cli/commands/setup.js";
import { grokStatus } from "../src/setup/grok.js";
import { detachAllClients, restoreClient, setupStatus } from "../src/setup/index.js";
import { grokConfigFile } from "../src/shared/paths.js";
import { createServer } from "../src/proxy/server.js";
import { loadConfig, saveConfig } from "../src/shared/config.js";

function isolate() {
  const home = mkHome("grok");
  Object.assign(process.env, cliEnv(home, { GROK_HOME: path.join(home, "custom grok"), AERIAL_API_KEY: "aerial_grok_fixture", AERIAL_GITHUB_TOKEN: "github-grok-test" }));
  fs.mkdirSync(process.env.GROK_HOME);
  return grokConfigFile();
}
const offline = (model, effort) => runSetupCli("grok", ["--configure-only", "--model", model, "--effort", effort]);

async function startGrokProxy(context) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  saveConfig({ ...loadConfig(), port: server.address().port });
  return server;
}

test("invalid Grok effort lists only Grok levels before discovery or writes", async context => {
  const file = isolate();
  const fetchMock = context.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected discovery"); });
  for (const effort of ["unknown", "max", "ultracode"]) {
    await assert.rejects(runSetupCli("grok", ["--effort", effort]), /Invalid --effort .* for Grok CLI\. Allowed: low, medium, high, xhigh\.$/);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(process.env.AERIAL_CONFIG_DIR), false);
});

test("Grok setup selects only a Copilot Grok Responses model and verifies it before writing", async context => {
  const file = isolate();
  const original = "[models]\n# keep this comment\ntemperature = 0.3\n";
  fs.writeFileSync(file, original);
  const server = await startGrokProxy(context);
  const originalFetch = globalThis.fetch;
  const requests = [], output = [];
  let denied = true;
  context.mock.method(console, "log", (...args) => output.push(args.join(" ")));
  context.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).startsWith("http://127.0.0.1")) return originalFetch(url, init);
    if (String(url).includes("copilot_internal")) return Response.json({ token: "grok-fixture-upstream" });
    if (String(url).endsWith("/models")) return Response.json({ data: ["gpt-example", "grok-4.6", "grok-4.7", "grok-other"].map(id => ({ id,
      supported_endpoints: [id === "grok-other" ? "/chat/completions" : "/responses"], capabilities: { supports: { reasoning_effort: ["low", "high"] } } })) });
    assert.ok(String(url).endsWith("/responses"));
    requests.push(JSON.parse(Buffer.from(init.body).toString()));
    return denied ? Response.json({ error: "denied" }, { status: 403 }) : Response.json({ object: "response", output: [] });
  });
  await assert.rejects(runSetupCli("grok", ["--model", "grok-other"]), /does not advertise/);
  await assert.rejects(runSetupCli("grok", ["--model", "gpt-example"]), /Grok model ID/);
  await assert.rejects(runSetupCli("grok", ["--model", "grok-4.7", "--effort", "medium"]), /does not support/);
  assert.equal(requests.length, 0);
  await assert.rejects(runSetupCli("grok", ["--effort", "high"]), /configuration was not changed/i);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(grokStatus().backups.length, 0);
  denied = false;
  await runSetupCli("grok", ["--effort", "high"]);
  assert.deepEqual(requests.map(request => request.model), ["grok-4.7", "grok-4.7"]);
  assert.ok(!output.some(line => line.includes("gpt-example")));
  const saved = fs.readFileSync(file, "utf8");
  assert.match(saved, /# keep this comment/);
  const doc = parseToml(saved), entry = doc.model[doc.models.default];
  assert.equal(entry.model, "grok-4.7");
  assert.equal(entry.api_backend, "responses");
  assert.equal(entry.base_url, "http://127.0.0.1:" + server.address().port + "/v1");
  assert.equal(entry.reasoning_effort, "high");
  assert.deepEqual(doc.auth_provider[entry.auth_provider].args.slice(-2), ["key", "print"]);
  assert.equal(setupStatus().clients.grok.state, "aerial");
  for (const secret of [process.env.AERIAL_API_KEY, process.env.AERIAL_GITHUB_TOKEN]) assert.ok(!(saved + output.join(" ") + JSON.stringify(setupStatus())).includes(secret));
  await runSetupCli("restore", ["grok", "--latest"]);
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

test("switching to a Grok model without advertised effort clears only the managed effort settings", async context => {
  const file = isolate();
  await startGrokProxy(context);
  await offline("grok-4.7", "high");
  const previous = parseToml(fs.readFileSync(file, "utf8"));
  previous.model["aerial-grok"].temperature = 0.4;
  const edited = stringifyToml(previous);
  fs.writeFileSync(file, edited);

  const originalFetch = globalThis.fetch;
  const requests = [];
  context.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).startsWith("http://127.0.0.1:")) return originalFetch(url, init);
    if (String(url).includes("copilot_internal")) return Response.json({ token: "grok-fixture-upstream" });
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "grok-basic", supported_endpoints: ["/responses"] }] });
    assert.ok(String(url).endsWith("/responses"));
    requests.push(JSON.parse(Buffer.from(init.body).toString()));
    return Response.json({ object: "response", output: [] });
  });
  await assert.rejects(runSetupCli("grok", ["--model", "grok-basic", "--effort", "high"]), /grok-basic.*Omit --effort/);
  assert.equal(requests.length, 0);
  assert.equal(fs.readFileSync(file, "utf8"), edited);
  await runSetupCli("grok", ["--model", "grok-basic"]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].reasoning, undefined);
  const entry = parseToml(fs.readFileSync(file, "utf8")).model["aerial-grok"];
  assert.equal(entry.model, "grok-basic");
  assert.equal(entry.reasoning_effort, undefined);
  assert.equal(entry.supports_reasoning_effort, undefined);
  assert.equal(entry.temperature, 0.4);
  assert.equal(grokStatus().effort, undefined);
  assert.ok(restoreClient("grok").restored);
  assert.equal(fs.readFileSync(file, "utf8"), edited);
});

test("Grok restore and teardown retain the baseline and edits across repeated setup", async () => {
  const file = isolate();
  await offline("grok-4.7", "low");
  fs.appendFileSync(file, '\n[ui]\ntheme = "dark"\n');
  await offline("grok-4.6", "high");
  assert.ok(restoreClient("grok").restored);
  assert.equal(grokStatus().model, "grok-4.7");
  fs.appendFileSync(file, '# after restore\n');
  const result = detachAllClients().results.grok;
  assert.ok(result.ok, result.error);
  const detached = fs.readFileSync(file, "utf8");
  assert.deepEqual(parseToml(detached), parseToml('[ui]\ntheme = "dark"\n'));
  assert.match(detached, /# after restore/);
  assert.equal(grokStatus().state, "other");
});

test("offline Grok setup is explicit and refuses to overwrite an unrelated profile", async () => {
  const file = isolate();
  await assert.rejects(runSetupCli("grok", ["--configure-only"]), /requires --model/);
  await assert.rejects(offline("gpt-test", "high"), /Grok model ID/);
  assert.ok(!fs.existsSync(file));
  await offline("grok-4.7", "high");
  assert.ok(detachAllClients().results.grok.detached);
  assert.ok(!fs.existsSync(file));
  const collision = '[model.aerial-grok]\nmodel = "other"\n';
  fs.writeFileSync(file, collision);
  await assert.rejects(offline("grok-4.7", "high"), /reserved name/);
  assert.equal(fs.readFileSync(file, "utf8"), collision);
});

test("Grok setup rejects remote hosts and redacts malformed config before discovery", async context => {
  const file = isolate();
  context.mock.method(globalThis, "fetch", () => assert.fail("must not make a network request"));
  const config = loadConfig();
  saveConfig({ ...config, host: "remote.invalid" });
  await assert.rejects(runSetupCli("grok", []), /loopback/);
  assert.ok(!fs.existsSync(file));
  saveConfig(config);
  fs.writeFileSync(file, 'api_key = "sensitive-fixture-text" ???');
  await assert.rejects(runSetupCli("grok", []), error => error.message.includes("TOML") && !error.message.includes("sensitive-fixture-text"));
  assert.equal(grokStatus().backups.length, 0);
});
