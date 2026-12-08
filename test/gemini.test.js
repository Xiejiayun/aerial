import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";

process.env.AERIAL_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "aerial-gemini-"));
process.env.AERIAL_API_KEY = "gemini-local-test-key";
process.env.AERIAL_GITHUB_TOKEN = "github-test-gemini";
delete process.env.AERIAL_UPSTREAM_PROXY;
const { createServer } = await import("../src/proxy/server.js");
const { ensureApiKey } = await import("../src/shared/config.js");
const { _resetCopilotTokenCacheForTests } = await import("../src/shared/auth.js");
const { clearModelCatalogCacheForTests } = await import("../src/proxy/model-catalog.js");
const { _resetForTests } = await import("../src/shared/log.js");
ensureApiKey();
const originalFetch = globalThis.fetch;
const model = "gemini-test";
const catalog = [
  { id: model, name: "Gemini Test", supported_endpoints: ["/chat/completions"], capabilities: { limits: { max_prompt_tokens: 10000, max_output_tokens: 1000 } } },
  { id: "gpt-test", supported_endpoints: ["/chat/completions"] },
  { id: "gemini-unavailable", supported_endpoints: [] }
];
const input = { contents: [{ role: "user", parts: [{ text: "hello" }] }] };
const headers = { "x-goog-api-key": process.env.AERIAL_API_KEY, "content-type": "application/json" };

test.beforeEach(() => { _resetCopilotTokenCacheForTests(); clearModelCatalogCacheForTests(); });
test.afterEach(() => { globalThis.fetch = originalFetch; _resetForTests(); delete process.env.AERIAL_LOG_FILE; });

async function listen(t) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

function upstream(handler) {
  let tokenCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("copilot_internal")) return Response.json({ token: `copilot-gemini-token-${++tokenCalls}` });
    if (String(url).endsWith("/models")) return Response.json({ data: catalog });
    return handler(String(url), init);
  };
  return () => tokenCalls;
}

test("native model list/get filters Gemini chat models without replacing OpenAI discovery", async t => {
  upstream(() => { throw new Error("must not infer"); });
  const base = await listen(t);
  const native = await originalFetch(base + "/v1beta/models", { headers });
  assert.equal(native.status, 200);
  const listed = (await native.json()).models;
  assert.deepEqual(listed.map(m => m.name), ["models/gemini-test"]);
  assert.equal(listed[0].inputTokenLimit, 10000);
  assert.ok(listed[0].supportedGenerationMethods.includes("generateContent"));
  const detail = await originalFetch(base + `/v1beta/models/${model}`, { headers });
  assert.deepEqual(await detail.json(), listed[0]);
  const openai = await originalFetch(base + "/v1/models");
  assert.equal((await openai.json()).data.length, 3);
});

test("native generation authenticates x-goog-api-key and translates a full HTTP response", async t => {
  upstream((url, init) => {
    assert.equal(url, "https://api.githubcopilot.com/chat/completions");
    const body = JSON.parse(Buffer.from(init.body).toString());
    assert.equal(body.model, model);
    assert.equal(body.messages[0].role, "user");
    assert.equal(init.headers["x-goog-api-key"], undefined);
    assert.equal(init.headers["x-api-key"], undefined);
    assert.equal(init.headers.authorization, "Bearer copilot-gemini-token-1");
    return Response.json({ id: "chat-test", choices: [{ index: 0, message: { role: "assistant", content: "hello back" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
  });
  const base = await listen(t);
  for (const version of ["v1beta", "v1"]) {
    const r = await originalFetch(`${base}/${version}/models/${model}:generateContent`, { method: "POST", headers, body: JSON.stringify(input) });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.candidates[0].content.parts[0].text, "hello back");
    assert.equal(body.usageMetadata.totalTokenCount, 6);
  }
});

test("agy image tool results reach Copilot as vision requests after the matched tool reply", async t => {
  upstream((url, init) => {
    assert.equal(init.headers["copilot-vision-request"], "true");
    const { messages } = JSON.parse(Buffer.from(init.body).toString());
    assert.deepEqual(messages.map(message => message.role), ["user", "assistant", "tool", "user"]);
    assert.equal(messages[2].tool_call_id, messages[1].tool_calls[0].id);
    assert.equal(messages[2].content, '{"output":"preview"}');
    assert.equal(messages[3].content[1].image_url.url, "data:image/png;base64,YQ==");
    return Response.json({ choices: [{ message: { role: "assistant", content: "received" }, finish_reason: "stop" }] });
  });
  const base = await listen(t);
  const contents = [...input.contents,
    { role: "model", parts: [{ functionCall: { name: "read_file", args: {} } }] },
    { role: "model", parts: [{ functionResponse: { name: "read_file", response: { output: "preview" }, parts: [{ inlineData: { mimeType: "image/png", data: "YQ" } }] } }] }
  ];
  const result = await originalFetch(`${base}/v1/models/${model}:generateContent`, { method: "POST", headers, body: JSON.stringify({ contents }) });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).candidates[0].content.parts[0].text, "received");
});

test("native unauthorized uploads are rejected before body or upstream work", async t => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("must not contact Copilot"); };
  const base = await listen(t);
  const result = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/v1beta/models/${model}:generateContent`, { method: "POST", headers: { "content-length": "33554433" } }, res => {
      let data = "";
      res.on("data", chunk => { data += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, data: JSON.parse(data) }));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(result.status, 401);
  assert.equal(result.data.error.status, "UNAUTHENTICATED");
  assert.equal(calls, 0);
});

test("countTokens is explicitly estimated and query keys are absent from logs", async t => {
  upstream(() => { throw new Error("must not infer"); });
  const log = path.join(process.env.AERIAL_CONFIG_DIR, "query-key.log");
  process.env.AERIAL_LOG_FILE = log;
  const base = await listen(t);
  const r = await originalFetch(`${base}/v1beta/models/${model}:countTokens?key=${process.env.AERIAL_API_KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-aerial-token-count"), "estimate");
  assert.ok((await r.json()).totalTokens > 0);
  _resetForTests();
  const text = fs.readFileSync(log, "utf8");
  assert.ok(!text.includes(process.env.AERIAL_API_KEY));
  assert.ok(!text.includes("?key="));
});

test("invalid JSON, unknown model and upstream rate limits use Google error envelopes", async t => {
  upstream(() => Response.json({ error: { message: "private upstream details" } }, { status: 429, headers: { "retry-after": "3" } }));
  const base = await listen(t);
  const invalid = await originalFetch(`${base}/v1beta/models/${model}:generateContent`, { method: "POST", headers, body: "{" });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.status, "INVALID_ARGUMENT");
  const unknown = await originalFetch(`${base}/v1beta/models/gemini-unknown:generateContent`, { method: "POST", headers, body: JSON.stringify(input) });
  assert.equal(unknown.status, 404);
  const limited = await originalFetch(`${base}/v1beta/models/${model}:generateContent`, { method: "POST", headers, body: JSON.stringify(input) });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "3");
  const error = (await limited.json()).error;
  assert.equal(error.status, "RESOURCE_EXHAUSTED");
  assert.ok(!error.message.includes("private upstream details"));
});

test("native inference refreshes once on 401 and replays the converted body", async t => {
  let firstBody;
  let calls = 0;
  const tokens = upstream((url, init) => {
    calls++;
    const body = Buffer.from(init.body).toString();
    if (calls === 1) {
      firstBody = body;
      return Response.json({ error: "expired" }, { status: 401 });
    }
    assert.equal(body, firstBody);
    assert.equal(init.headers.authorization, "Bearer copilot-gemini-token-2");
    return Response.json({ choices: [{ index: 0, message: { content: "refreshed" }, finish_reason: "stop" }] });
  });
  const base = await listen(t);
  const r = await originalFetch(`${base}/v1beta/models/${model}:generateContent`, { method: "POST", headers, body: JSON.stringify(input) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).candidates[0].content.parts[0].text, "refreshed");
  assert.equal(calls, 2);
  assert.equal(tokens(), 2);
});

test("HTTP streaming exposes native SSE and JSON arrays with usage", async t => {
  upstream((url, init) => {
    const body = JSON.parse(Buffer.from(init.body).toString());
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    const data = [
      { choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }
    ].map(chunk => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("") + "data: [DONE]\r\n\r\n";
    return new Response(data, { headers: { "content-type": "text/event-stream", "x-request-id": "gemini-stream-request" } });
  });
  const base = await listen(t);
  for (const suffix of ["?alt=sse", ""]) {
    const r = await originalFetch(`${base}/v1beta/models/${model}:streamGenerateContent${suffix}`, { method: "POST", headers, body: JSON.stringify(input) });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-request-id"), "gemini-stream-request");
    const text = await r.text();
    const chunks = suffix ? text.split("\n\n").filter(Boolean).map(frame => JSON.parse(frame.replace(/^data: ?/, ""))) : JSON.parse(text);
    assert.ok(chunks.some(chunk => chunk.candidates?.[0]?.content?.parts?.some(part => part.text === "Hi")));
    assert.ok(chunks.some(chunk => chunk.usageMetadata?.totalTokenCount === 3));
    assert.ok(!text.includes("[DONE]"));
  }
});

test("disconnecting a native stream cancels the upstream operation", async t => {
  let signal;
  let cancelled = false;
  const encoder = new TextEncoder();
  upstream((url, init) => {
    signal = init.signal;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode('data: {"choices":[{"index":0,"delta":{"content":"first"},"finish_reason":null}]}\n\n')); },
      cancel() { cancelled = true; }
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const base = await listen(t);
  const controller = new AbortController();
  const r = await originalFetch(`${base}/v1beta/models/${model}:streamGenerateContent?alt=sse`, { method: "POST", headers, body: JSON.stringify(input), signal: controller.signal });
  const reader = r.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /first/);
  controller.abort();
  await reader.cancel().catch(() => {});
  for (let i = 0; i < 100 && !cancelled; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(signal.aborted, true);
  assert.equal(cancelled, true);
});

test("Gemini keys do not authenticate other API routes", async t => {
  const base = await listen(t);
  const r = await originalFetch(`${base}/v1/chat/completions?key=${process.env.AERIAL_API_KEY}`, { method: "POST", headers, body: JSON.stringify({ model }) });
  assert.equal(r.status, 401);
});

test("catalog lookup refreshes a rejected token before native generation", async t => {
  let tokenCalls = 0;
  let modelCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("copilot_internal")) return Response.json({ token: `catalog-token-${++tokenCalls}` });
    if (String(url).endsWith("/models")) {
      assert.equal(init.method, "GET");
      assert.equal(init.body, undefined);
      modelCalls++;
      if (modelCalls === 1) return new Response("expired", { status: 401 });
      assert.equal(init.headers.authorization, "Bearer catalog-token-2");
      return Response.json({ data: catalog });
    }
    return Response.json({ choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] });
  };
  const base = await listen(t);
  const r = await originalFetch(`${base}/v1beta/models/${model}:generateContent`, { method: "POST", headers, body: JSON.stringify(input) });
  assert.equal(r.status, 200);
  assert.equal(tokenCalls, 2);
  assert.equal(modelCalls, 2);
});

test("catalog rate limits preserve retry metadata with a JSON native error", async t => {
  globalThis.fetch = async url => String(url).includes("copilot_internal")
    ? Response.json({ token: "catalog-token" })
    : new Response("<h1>private</h1>", { status: 429, headers: { "content-type": "text/html", "retry-after": "9" } });
  const base = await listen(t);
  for (const suffix of ["", `/${model}:generateContent`]) {
    const r = await originalFetch(`${base}/v1beta/models${suffix}`, { headers, ...(suffix ? { method: "POST", body: JSON.stringify(input) } : {}) });
    assert.equal(r.status, 429);
    assert.equal(r.headers.get("content-type"), "application/json");
    assert.equal(r.headers.get("retry-after"), "9");
    assert.equal((await r.json()).error.status, "RESOURCE_EXHAUSTED");
  }
});

test("agy XHIGH reaches upstream as xhigh when the model supports it", async t => {
  let inferenceCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("copilot_internal")) return Response.json({ token: "thinking-token" });
    if (String(url).endsWith("/models")) return Response.json({ data: [{ ...catalog[0], capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh"] } } }] });
    inferenceCalls++;
    assert.equal(JSON.parse(Buffer.from(init.body).toString()).reasoning_effort, "xhigh");
    return Response.json({ choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] });
  };
  const base = await listen(t);
  const r = await originalFetch(`${base}/v1beta/models/${model}:generateContent`, { method: "POST", headers, body: JSON.stringify({ ...input, generationConfig: { thinkingConfig: { thinkingLevel: "XHIGH" } } }) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).candidates[0].content.parts[0].text, "ok");
  assert.equal(inferenceCalls, 1);
});

test("unsupported thinking settings fail before an inference request", async t => {
  let inferenceCalls = 0;
  globalThis.fetch = async url => {
    if (String(url).includes("copilot_internal")) return Response.json({ token: "thinking-token" });
    if (String(url).endsWith("/models")) return Response.json({ data: [{ ...catalog[0], capabilities: { supports: { reasoning_effort: ["low", "high"] } } }] });
    inferenceCalls++;
    throw new Error("must not infer");
  };
  const base = await listen(t);
  for (const thinkingConfig of [{ thinkingBudget: 0 }, { thinkingLevel: "XHIGH" }]) {
    const r = await originalFetch(`${base}/v1beta/models/${model}:generateContent`, { method: "POST", headers, body: JSON.stringify({ ...input, generationConfig: { thinkingConfig } }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error.message, /thinkingBudget: -1/);
  }
  assert.equal(inferenceCalls, 0);
});
