import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { cliEnv, cliPath, mkHome } from "./helpers.js";

test("foreground CLI serves setup and HTTP clients over loopback with a mock Copilot upstream", async context => {
  const home = mkHome("cli-gateway");
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const host = "127.0.0.1";
  const listener = createServer().listen(0, host);
  await once(listener, "listening");
  const port = listener.address().port;
  const base = `http://${host}:${port}`;
  const env = cliEnv(home, {
    AERIAL_GITHUB_TOKEN: "gateway-github-fixture", AERIAL_API_KEY: "aerial_gateway_fixture",
    AERIAL_TEST_GATEWAY_PORT: String(port), AERIAL_SERVICE_DRYRUN: "1",
    AERIAL_RESPONSES_WEBSOCKET: "off", AERIAL_UPSTREAM_PROXY: "", AERIAL_LOG_FILE: ""
  });
  const preload = new URL("../test-support/loopback-upstream.js", import.meta.url).href;
  const entry = ["--import", preload, cliPath];
  const run = args => spawnSync(process.execPath, [...entry, ...args], { env, encoding: "utf8", timeout: 20000, windowsHide: true });
  const config = run(["config", "set", "port", String(port)]);
  await new Promise(resolve => listener.close(resolve));
  assert.ifError(config.error);
  assert.equal(config.status, 0, config.stderr);

  const gateway = spawn(process.execPath, [...entry, "start"], { env, timeout: 45000, windowsHide: true });
  const closed = once(gateway, "close");
  let output = "";
  gateway.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  const ready = new Promise(resolve => {
    gateway.stderr.setEncoding("utf8").on("data", chunk => {
      output += chunk;
      if (output.includes('"event":"server_start"')) resolve(true);
    });
  });
  try {
    assert.equal(await Promise.race([ready, closed.then(() => false)]), true, output);
    const request = (route, options) => fetch(`${base}${route}`, { ...options, redirect: "error", signal: AbortSignal.timeout(10000) });
    const health = await request("/health");
    assert.deepEqual(await health.json(), { service: "aerial", ok: true, host, port });
    const models = await request("/v1/models");
    assert.deepEqual((await models.json()).data[0].aerial.routes, ["responses"]);

    const setup = run(["setup", "codex", "--model", "gpt-loopback", "--effort", "high"]);
    assert.ifError(setup.error);
    assert.equal(setup.status, 0, setup.stderr);
    assert.match(setup.stdout, /verified: local proxy, key helper, upstream responses route/);
    const settings = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    assert.ok(settings.includes(`${base}/v1`));
    assert.match(settings, /\[model_providers\.aerial\.auth\]/);

    const headers = { authorization: `Bearer ${env.AERIAL_API_KEY}`, "content-type": "application/json" };
    const post = (route, body) => request(route, { method: "POST", headers, body });
    for (const route of ["/v1/responses", "/v1/messages", "/v1/chat/completions"]) {
      const invalid = await post(route, "{");
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).error.type, "invalid_request_error");
    }
    const input = "loopback-private-prompt";
    const payload = { model: "gpt-loopback", input };
    const response = await post("/v1/responses", JSON.stringify(payload));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).usage.input_tokens_details.cached_tokens, 5);
    const stream = await post("/v1/responses", JSON.stringify({ ...payload, stream: true }));
    assert.match(stream.headers.get("content-type"), /text\/event-stream/);
    assert.equal(await stream.text(), "data: [DONE]\n\n");
    const count = await post("/v1/messages/count_tokens", JSON.stringify({ messages: [{ role: "user", content: input }] }));
    assert.equal(count.headers.get("x-aerial-token-count"), "estimate");
    assert.ok((await count.json()).input_tokens > 0);
    output += setup.stdout + setup.stderr + settings;
  } finally {
    gateway.kill();
    await closed;
  }
  assert.doesNotMatch(output, /loopback-private-prompt|aerial_gateway_fixture|gateway-github-fixture|gateway-upstream-fixture/);
});
