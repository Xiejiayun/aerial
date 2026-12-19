import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { once } from "node:events";
import { spawnSync } from "node:child_process";

process.env.AERIAL_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "aerial-server-test-"));
process.env.AERIAL_API_KEY = "aerial_test_key";

const { createServer } = await import("../src/proxy/server.js");
const { _resetCopilotTokenCacheForTests } = await import("../src/shared/auth.js");
const { ensureApiKey } = await import("../src/shared/config.js");

test.beforeEach(() => {
  _resetCopilotTokenCacheForTests();
});

async function listenOnRandomPort(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function readSocketData(socket, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    let data = "";
    const timer = setTimeout(() => reject(new Error("timed out waiting for response")), timeoutMs);
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      clearTimeout(timer);
      resolve(data);
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitFor(predicate, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out waiting for condition"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test("server rejects websocket upgrade explicitly", async () => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();

  const socket = net.createConnection({ host: "127.0.0.1", port });
  socket.write([
    "GET /v1/responses HTTP/1.1",
    `Host: 127.0.0.1:${port}`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    "",
    ""
  ].join("\r\n"));

  let data = "";
  socket.on("data", (chunk) => { data += chunk.toString("utf8"); });
  await once(socket, "end");
  server.close();

  assert.match(data, /501 Not Implemented/);
  assert.match(data, /Aerial does not expose a client WebSocket/);
  assert.match(data, /HTTP POST \/v1\/responses/);
  assert.match(data, /internal opt-in transport/);
  assert.doesNotMatch(data, /WebSocket Responses is not implemented/);
});

for (const timing of ["during response", "after response"]) {
  test(`websocket socket errors ${timing} close only the failed connection`, () => {
    // Run outside the test runner: an unhandled Socket error must really exit
    // the child, not get intercepted by a test-level uncaughtException hook.
    const script = `
      import assert from "node:assert/strict";
      import net from "node:net";
      import { once } from "node:events";
      import { createServer } from ${JSON.stringify(new URL("../src/proxy/server.js", import.meta.url).href)};
      const server = createServer();
      let failedSocket;
      let injected;
      const injection = new Promise((resolve) => { injected = resolve; });
      server.prependOnceListener("upgrade", (_req, socket) => {
        failedSocket = socket;
        const fail = () => {
          socket.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
          // Keep handling errors until the socket has fully closed.
          socket.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
          injected();
        };
        if (${JSON.stringify(timing)} === "during response") {
          socket.end = () => { fail(); return socket; };
        } else {
          setImmediate(fail);
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address();
      const client = net.createConnection({ host: "127.0.0.1", port });
      client.on("error", () => {});
      client.resume();
      client.write("GET /v1/responses HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n");
      await injection;
      assert.equal(failedSocket.destroyed, true);
      const response = await fetch("http://127.0.0.1:" + port + "/health", { signal: AbortSignal.timeout(2000) });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).service, "aerial");
      client.destroy();
      server.close();
      await once(server, "close");
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
  });
}

test("GET / serves friendly status without requiring the Aerial API key", async () => {
  const server = createServer();
  const port = await listenOnRandomPort(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.service, "aerial");
    assert.equal(body.ok, true);
    assert.match(body.message, /Aerial is running/);
    assert.equal(body.endpoints.health, "/health");
    assert.ok(Array.isArray(body.next_steps) && body.next_steps.length > 0);
    for (const step of body.next_steps) {
      assert.doesNotMatch(step, /aerial_test_key/);
    }
    assert.doesNotMatch(JSON.stringify(body), /aerial_test_key/);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("model routes under /v1 still require the Aerial API key after adding root route", async () => {
  const server = createServer();
  const port = await listenOnRandomPort(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/responses`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error.type, "authentication_error");
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("protected routes reject missing auth before reading the request body", async () => {
  const server = createServer();
  const port = await listenOnRandomPort(server);
  const socket = net.createConnection({ host: "127.0.0.1", port });
  try {
    socket.write([
      "POST /v1/responses HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      "Content-Type: application/json",
      "Content-Length: 104857600",
      "",
      ""
    ].join("\r\n"));

    const data = await readSocketData(socket);
    assert.match(data, /401 Unauthorized/);
    assert.match(data, /Invalid or missing Aerial API key/);
  } finally {
    socket.destroy();
    server.close();
    await once(server, "close");
  }
});

test("conversation routes reject invalid JSON objects locally before contacting Copilot", async context => {
  ensureApiKey();
  const server = createServer();
  const port = await listenOnRandomPort(server);
  const localFetch = globalThis.fetch;
  const upstream = context.mock.method(globalThis, "fetch", async () => assert.fail("unexpected upstream call"));
  try {
    for (const route of ["responses", "messages", "chat/completions"]) {
      for (const body of ['{"input":', "", "null", "[]", '"text"']) {
        const response = await localFetch(`http://127.0.0.1:${port}/v1/${route}`, {
          method: "POST", headers: { "x-api-key": "aerial_test_key", "content-type": "application/json" }, body
        });
        assert.equal(response.status, 400, `${route}: ${body}`);
        assert.deepEqual((await response.json()).error, { type: "invalid_request_error", message: "Expected a JSON object." });
      }
    }
    assert.equal(upstream.mock.callCount(), 0);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("protected routes reject oversized authenticated bodies", async () => {
  ensureApiKey();
  const server = createServer();
  const port = await listenOnRandomPort(server);
  const socket = net.createConnection({ host: "127.0.0.1", port });
  try {
    socket.write([
      "POST /v1/responses HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      "Authorization: Bearer aerial_test_key",
      "Content-Type: application/json",
      "Content-Length: 33554433",
      "",
      ""
    ].join("\r\n"));

    const data = await readSocketData(socket);
    assert.match(data, /413 Payload Too Large/);
    assert.match(data, /request_entity_too_large/);
  } finally {
    socket.destroy();
    server.close();
    await once(server, "close");
  }
});

test("GET /v1/models without GitHub login returns 401 login_required (no Aerial API key required)", async () => {
  delete process.env.AERIAL_GITHUB_TOKEN;
  const server = createServer();
  const port = await listenOnRandomPort(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(res.status, 401);
    const headers = Object.fromEntries(res.headers.entries());
    assert.equal(headers["www-authenticate"], undefined, "must not trigger browser basic-auth prompt");
    assert.equal(headers["access-control-allow-origin"], undefined, "must not advertise open CORS");
    const body = await res.json();
    assert.equal(body.error.type, "authentication_error");
    assert.equal(body.error.aerial.status, "login_required");
    const serialized = JSON.stringify(body);
    assert.doesNotMatch(serialized, /aerial_test_key/);
    assert.doesNotMatch(serialized, /Bearer/);
    assert.doesNotMatch(serialized, /AERIAL_API_KEY/);
    assert.doesNotMatch(serialized, /\/Users\/|C:\\\\|\/home\//);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("GET /v1/models reports invalid HTTP 200 catalogs as JSON while preserving request IDs", async () => {
  process.env.AERIAL_GITHUB_TOKEN = "github-test-token";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes("copilot_internal")) return Response.json({ token: "test-token" });
    assert.ok(String(url).endsWith("/models"));
    return new Response("<html>not a catalog</html>", { headers: { "content-type": "text/html", "x-request-id": "models-request" } });
  };
  const server = createServer();
  const port = await listenOnRandomPort(server);
  try {
    const response = await originalFetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(response.status, 502);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.equal(response.headers.get("x-request-id"), "models-request");
    const body = await response.json();
    assert.match(body.error.message, /invalid model catalog/);
    assert.doesNotMatch(JSON.stringify(body), /<html>/);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AERIAL_GITHUB_TOKEN;
    server.close();
    await once(server, "close");
  }
});

test("GET /v1/models with GitHub token but upstream 401 returns upstream_auth_failed", async () => {
  process.env.AERIAL_GITHUB_TOKEN = "github-test-token";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1:")) return originalFetch(url, init);
    if (target.includes("copilot_internal")) return Response.json({ token: "header.eyJleHAiOjk5OTk5OTk5OTl9.sig" });
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } });
  };
  const server = createServer();
  const port = await listenOnRandomPort(server);
  try {
    const res = await globalThis.fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error.aerial.status, "upstream_auth_failed");
    assert.equal(body.error.aerial.upstream_status, 401);
    assert.match(body.error.message, /aerial login --force/);
    const headers = Object.fromEntries(res.headers.entries());
    assert.equal(headers["www-authenticate"], undefined);
    assert.equal(headers["access-control-allow-origin"], undefined);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AERIAL_GITHUB_TOKEN;
    server.close();
    await once(server, "close");
  }
});

test("GET /v1/models returns upstream_auth_failed when copilot_internal token exchange returns 401", async () => {
  process.env.AERIAL_GITHUB_TOKEN = "github-test-token-exchange";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1:")) return originalFetch(url, init);
    if (target.includes("copilot_internal")) {
      return new Response(JSON.stringify({ message: "token rejected" }), { status: 401, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };
  const server = createServer();
  const port = await listenOnRandomPort(server);
  try {
    const res = await globalThis.fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(res.status, 401, "must surface 401, not 500");
    const body = await res.json();
    assert.equal(body.error.type, "authentication_error");
    assert.equal(body.error.aerial.status, "upstream_auth_failed");
    assert.equal(body.error.aerial.upstream_status, 401);
    assert.match(body.error.message, /aerial login --force/);
    const serialized = JSON.stringify(body);
    assert.doesNotMatch(serialized, /token rejected/, "must not leak upstream body");
    assert.doesNotMatch(serialized, /github-test-token-exchange/, "must not leak github token");
    const headers = Object.fromEntries(res.headers.entries());
    assert.equal(headers["www-authenticate"], undefined);
    assert.equal(headers["access-control-allow-origin"], undefined);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AERIAL_GITHUB_TOKEN;
    server.close();
    await once(server, "close");
  }
});

test("GET /v1/models distinguishes denied subscription access from expired login on 403", async () => {
  process.env.AERIAL_GITHUB_TOKEN = "github-test-token-403";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1:")) return originalFetch(url, init);
    if (target.includes("copilot_internal")) {
      return new Response(JSON.stringify({ message: "forbidden" }), { status: 403, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };
  const server = createServer();
  const port = await listenOnRandomPort(server);
  try {
    const res = await globalThis.fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error.aerial.status, "upstream_access_denied");
    assert.equal(body.error.aerial.upstream_status, 403);
    assert.match(body.error.message, /subscription/);
    assert.doesNotMatch(body.error.message, /login --force/);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AERIAL_GITHUB_TOKEN;
    server.close();
    await once(server, "close");
  }
});

test("mid-stream upstream failure does not crash the server after headers are sent", async () => {
  process.env.AERIAL_GITHUB_TOKEN = "github-test-token-stream-error";
  ensureApiKey();
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  let upstreamController;
  const upstreamBody = new ReadableStream({
    start(controller) {
      upstreamController = controller;
      controller.enqueue(encoder.encode("data: {\"type\":\"response.in_progress\"}\n\n"));
    }
  });
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1:")) return originalFetch(url, init);
    if (target.includes("copilot_internal")) return Response.json({ token: "header.eyJleHAiOjk5OTk5OTk5OTl9.sig" });
    if (target.endsWith("/models")) return Response.json({ data: [] });
    if (target.endsWith("/responses")) {
      return new Response(upstreamBody, { headers: { "content-type": "text/event-stream" } });
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };

  const server = createServer();
  const port = await listenOnRandomPort(server);
  try {
    const response = await originalFetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { authorization: "Bearer aerial_test_key", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-test", input: "hello", stream: true })
    });
    upstreamController.error(new Error("simulated upstream stream failure"));
    await assert.rejects(response.text());

    const health = await originalFetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).service, "aerial");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AERIAL_GITHUB_TOKEN;
    server.close();
    await once(server, "close");
  }
});

test("client disconnect during response backpressure cancels the upstream stream", async () => {
  process.env.AERIAL_GITHUB_TOKEN = "github-test-token-backpressure";
  ensureApiKey();
  const originalFetch = globalThis.fetch;
  let upstreamCanceled = false;
  let sentChunk = false;
  const upstreamBody = new ReadableStream({
    pull(controller) {
      if (sentChunk) return;
      sentChunk = true;
      controller.enqueue(new Uint8Array(4 * 1024 * 1024));
    },
    cancel() {
      upstreamCanceled = true;
    }
  });
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1:")) return originalFetch(url, init);
    if (target.includes("copilot_internal")) return Response.json({ token: "header.eyJleHAiOjk5OTk5OTk5OTl9.sig" });
    if (target.endsWith("/models")) return Response.json({ data: [] });
    if (target.endsWith("/responses")) {
      return new Response(upstreamBody, { headers: { "content-type": "application/octet-stream" } });
    }
    throw new Error(`unexpected fetch in test: ${target}`);
  };

  const server = createServer();
  const port = await listenOnRandomPort(server);
  const socket = net.createConnection({ host: "127.0.0.1", port });
  try {
    const body = JSON.stringify({ model: "gpt-test", input: "hello", stream: true });
    socket.write([
      "POST /v1/responses HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      "Authorization: Bearer aerial_test_key",
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(body)}`,
      "",
      body
    ].join("\r\n"));
    await once(socket, "data");
    socket.destroy();
    await waitFor(() => upstreamCanceled);
  } finally {
    socket.destroy();
    globalThis.fetch = originalFetch;
    delete process.env.AERIAL_GITHUB_TOKEN;
    server.close();
    await once(server, "close");
  }
});
