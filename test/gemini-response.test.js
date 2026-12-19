import assert from "node:assert/strict";
import test from "node:test";
import { chatStreamToGemini, chatToGemini } from "../src/proxy/gemini-response.js";

const encoder = new TextEncoder();
const model = "gemini-test";

function completion(message, finish = "stop", extra = {}) {
  return { id: "chat-test", model, choices: [{ index: 0, message, finish_reason: finish }], ...extra };
}

function frame(delta = {}, finish = null, index = 0, extra = {}) {
  return { id: "chat-test", model, choices: [{ index, delta, finish_reason: finish }], ...extra };
}

function sse(...payloads) {
  return payloads.map((payload) => `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`).join("");
}

function bytesStream(text, size = 100000) {
  const bytes = encoder.encode(text);
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) controller.close();
      else {
        controller.enqueue(bytes.slice(offset, offset + size));
        offset += size;
      }
    }
  }, { highWaterMark: 0 });
}

async function chunksFrom(text, options, size) {
  const response = await new Response(chatStreamToGemini(bytesStream(text, size), model, options)).text();
  return options?.sse === false ? JSON.parse(response) : response.trim().split("\n\n").map((event) => JSON.parse(event.slice(6)));
}

test("Gemini responses preserve candidates, model, identity and usage", () => {
  const result = chatToGemini(completion({ content: "Hello" }, "stop", {
    usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 2 } }
  }), "fallback");
  assert.deepEqual(result, {
    candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Hello" }] }, finishReason: "STOP" }],
    modelVersion: model,
    responseId: "chat-test",
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 17, cachedContentTokenCount: 3, thoughtsTokenCount: 2 }
  });
  assert.equal(chatToGemini({ choices: [{ message: { content: "Hello" }, finish_reason: "stop" }] }, "fallback").modelVersion, "fallback");
});

test("Gemini reasoning is opt-in and only comes from actual upstream text", () => {
  const payload = completion({ reasoning_content: "Let me think", content: [{ type: "text", text: "Answer" }] });
  assert.deepEqual(chatToGemini(payload, model).candidates[0].content.parts, [{ text: "Answer" }]);
  assert.deepEqual(chatToGemini(payload, model, { includeThoughts: true }).candidates[0].content.parts, [
    { text: "Let me think", thought: true }, { text: "Answer" }
  ]);
  assert.deepEqual(chatToGemini(completion({ content: "Answer" }), model, { includeThoughts: true }).candidates[0].content.parts, [{ text: "Answer" }]);
});

test("Gemini function responses retain IDs and explicit thought signatures", () => {
  const result = chatToGemini(completion({ content: null, tool_calls: [
    { id: "call-one", type: "function", function: { name: "weather", arguments: '{"city":"上海"}' }, extra_content: { google: { thought_signature: "upstream-signature" } } },
    { id: "call-two", type: "function", function: { name: "clock", arguments: "" } }
  ] }, "tool_calls"), model);
  assert.deepEqual(result.candidates[0].content.parts, [
    { functionCall: { name: "weather", args: { city: "上海" }, id: "call-one" }, thoughtSignature: "upstream-signature" },
    { functionCall: { name: "clock", args: {}, id: "call-two" } }
  ]);
  assert.equal(result.candidates[0].finishReason, "STOP");
});

test("Gemini finish reasons distinguish length, safety and unknown endings", () => {
  for (const [source, expected] of [["stop", "STOP"], ["tool_calls", "STOP"], ["function_call", "STOP"], ["length", "MAX_TOKENS"], ["content_filter", "SAFETY"], ["unrecognized", "OTHER"], ["constructor", "OTHER"]]) {
    assert.equal(chatToGemini(completion({ content: "" }, source), model).candidates[0].finishReason, expected);
  }
});

test("invalid non-streaming responses and malformed function arguments fail without leaking data", () => {
  for (const payload of [
    null, {}, { error: { message: "PRIVATE_PROMPT" } }, { choices: [] },
    completion({ content: { secret: "PRIVATE_PROMPT" } }),
    completion({ content: "PRIVATE_PROMPT" }, null),
    completion({ tool_calls: [{ function: { name: "tool", arguments: "PRIVATE_PROMPT" } }] }),
    completion({ tool_calls: [{ function: { name: "tool", arguments: "[]" } }] }),
    completion({ function_call: { name: "legacy-tool", arguments: "{}" } }),
    completion({ content: "hello" }, "stop", { usage: { prompt_tokens: -1 } })
  ]) {
    assert.throws(() => chatToGemini(payload, model), (error) => error.statusCode === 502 && !error.message.includes("PRIVATE_PROMPT"));
  }
});

test("non-streaming choices reject absent messages, wrong roles and duplicate indexes", () => {
  for (const payload of [
    completion({}), completion({ role: "assistant" }), completion({ content: null }),
    completion({ content: null, refusal: null, tool_calls: [] }),
    completion({ role: "user", content: "PRIVATE_PROMPT" }),
    completion({ role: null, content: "PRIVATE_PROMPT" }),
    { choices: [
      { index: 0, message: { content: "first" }, finish_reason: "stop" },
      { index: 0, message: { content: "second" }, finish_reason: "stop" }
    ] }
  ]) {
    assert.throws(() => chatToGemini(payload, model), (error) => error.statusCode === 502 && !error.message.includes("PRIVATE_PROMPT"));
  }
});

test("empty text, tool-only and blocked responses retain valid completion semantics", () => {
  assert.deepEqual(chatToGemini(completion({ role: "assistant", content: "" }), model).candidates[0], {
    index: 0, content: { role: "model", parts: [] }, finishReason: "STOP"
  });
  const toolOnly = chatToGemini(completion({ content: null, tool_calls: [
    { id: "call-empty", type: "function", function: { name: "clock", arguments: "{}" } }
  ] }), model);
  assert.deepEqual(toolOnly.candidates[0].content.parts, [{ functionCall: { name: "clock", args: {}, id: "call-empty" } }]);
  for (const message of [{}, { content: null }]) {
    assert.deepEqual(chatToGemini(completion(message, "content_filter"), model).candidates[0], {
      index: 0, content: { role: "model", parts: [] }, finishReason: "SAFETY"
    });
  }
  assert.deepEqual(chatToGemini(completion({ content: null, refusal: "Cannot comply" }), model).candidates[0].content.parts, [{ text: "Cannot comply" }]);
});

test("streaming rejects wrong roles and duplicate choice indexes within a frame", async () => {
  for (const text of [
    sse(frame({ role: "user", content: "PRIVATE_PROMPT" }, "stop"), "[DONE]"),
    sse({ choices: [
      { index: 0, delta: { content: "first" }, finish_reason: null },
      { index: 0, delta: { content: "second" }, finish_reason: null }
    ] }, frame({}, "stop"), "[DONE]")
  ]) {
    await assert.rejects(() => chunksFrom(text), (error) => error.statusCode === 502 && !error.message.includes("PRIVATE_PROMPT"));
  }
});

test("streaming parses split UTF-8, CRLF and multi-line SSE data", async () => {
  const first = JSON.stringify(frame({ role: "assistant", content: "你好 🌍" })).replace(',"choices"', ',\n"choices"');
  const text = `: keepalive\r\nevent: message\r\ndata: ${first.replace("\n", "\r\ndata: ")}\r\n\r\n` + sse(frame({}, "stop"), "[DONE]").replaceAll("\n", "\r\n");
  const chunks = await chunksFrom(text, {}, 1);
  assert.equal(chunks[0].candidates[0].content.parts[0].text, "你好 🌍");
  assert.equal(chunks[1].candidates[0].finishReason, "STOP");
  assert.equal(chunks.length, 2);
});

test("streaming accepts bare CR frames and a final unterminated DONE marker", async () => {
  const source = sse(frame({ content: "first" }), frame({}, "stop"), "[DONE]").trimEnd().replaceAll("\n", "\r");
  const chunks = await chunksFrom(source, {}, 1);
  assert.equal(chunks[0].candidates[0].content.parts[0].text, "first");
  assert.equal(chunks[1].candidates[0].finishReason, "STOP");
  assert.equal(chunks.length, 2);
});

test("streaming emits text before the upstream finishes and applies backpressure", async () => {
  let upstreamController;
  let reads = 0;
  const upstream = new ReadableStream({
    start(controller) { upstreamController = controller; },
    pull(controller) {
      reads++;
      if (reads === 1) controller.enqueue(encoder.encode(sse(frame({ content: "first" }), frame({ content: "second" }))));
    }
  }, { highWaterMark: 0 });
  const reader = chatStreamToGemini(upstream, model).getReader();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 0);
  assert.match(new TextDecoder().decode((await reader.read()).value), /first/);
  assert.equal(reads, 1);
  assert.match(new TextDecoder().decode((await reader.read()).value), /second/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  upstreamController.enqueue(encoder.encode(sse(frame({}, "stop"), "[DONE]")));
  assert.match(new TextDecoder().decode((await reader.read()).value), /STOP/);
  assert.equal((await reader.read()).done, true);
});

test("streaming assembles parallel tool calls by candidate, index and ID", async () => {
  const text = sse(
    frame({ tool_calls: [
      { index: 1, id: "b", type: "function", function: { name: "clock", arguments: '{"zone":' } },
      { index: 0, id: "a", type: "function", function: { name: "wea", arguments: '{"city":' } }
    ] }),
    frame({ tool_calls: [{ index: 0, id: "c", function: { name: "other", arguments: "{}" } }] }, null, 1),
    frame({ content: "Looking up", tool_calls: [
      { id: "a", function: { name: "ther", arguments: '"上海"}' }, extra_content: { google: { thought_signature: "signature-a" } } },
      { index: 1, function: { arguments: '"UTC"}' } }
    ] }),
    frame({}, "tool_calls"),
    frame({}, "tool_calls", 1),
    "[DONE]"
  );
  const chunks = await chunksFrom(text);
  assert.deepEqual(chunks[0].candidates[0].content.parts, [{ text: "Looking up" }]);
  assert.deepEqual(chunks[1].candidates[0].content.parts, [
    { functionCall: { name: "weather", args: { city: "上海" }, id: "a" }, thoughtSignature: "signature-a" },
    { functionCall: { name: "clock", args: { zone: "UTC" }, id: "b" } }
  ]);
  assert.deepEqual(chunks[2].candidates[0].content.parts, [{ functionCall: { name: "other", args: {}, id: "c" } }]);
  assert.equal(chunks[2].candidates[0].index, 1);
});

test("streaming reasoning honors includeThoughts and preserves usage-only final frames", async () => {
  const text = sse(
    frame({ reasoning_content: "Thinking" }), frame({ content: "Answer" }), frame({}, "stop"),
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8, completion_tokens_details: { reasoning_tokens: 2 } } },
    "[DONE]"
  );
  const ordinary = await chunksFrom(text);
  assert.equal(ordinary.length, 3);
  assert.deepEqual(ordinary[0].candidates[0].content.parts, [{ text: "Answer" }]);
  const thoughtful = await chunksFrom(text, { includeThoughts: true });
  assert.deepEqual(thoughtful[0].candidates[0].content.parts, [{ text: "Thinking", thought: true }]);
  assert.deepEqual(thoughtful.at(-1), {
    modelVersion: model, responseId: "chat-test",
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 3, totalTokenCount: 8, thoughtsTokenCount: 2 }
  });
});

test("non-SSE streaming produces a Gemini JSON array without DONE markers", async () => {
  const text = sse(frame({ content: "one" }), frame({ content: "two" }, "length"), "[DONE]");
  const sseChunks = await chunksFrom(text);
  const jsonChunks = await chunksFrom(text, { sse: false }, 4);
  assert.deepEqual(jsonChunks, sseChunks);
});

test("streaming rejects malformed, incomplete and errored upstream responses", async () => {
  for (const text of [
    "", sse("[DONE]"), sse(frame({ content: "partial" }), "[DONE]"),
    sse(frame({}, "stop")), sse("PRIVATE_PROMPT"),
    sse({ error: { message: "PRIVATE_PROMPT" } }),
    "event: error\ndata: PRIVATE_PROMPT\n\n",
    sse(frame({}, "stop")) + "event: error\n\n" + sse("[DONE]"),
    sse(frame({ tool_calls: [{ index: 0, function: { name: "tool", arguments: "PRIVATE_PROMPT" } }] }, "tool_calls"), "[DONE]"),
    sse(frame({}, "stop"), frame({ content: "after finish" }), "[DONE]")
  ]) {
    await assert.rejects(() => chunksFrom(text), (error) => error.statusCode === 502 && !error.message.includes("PRIVATE_PROMPT"));
  }
});

test("upstream failure after emitted text remains an error and is sanitized", async () => {
  let controller;
  const upstream = new ReadableStream({ start(value) { controller = value; } }, { highWaterMark: 0 });
  const reader = chatStreamToGemini(upstream, model).getReader();
  controller.enqueue(encoder.encode(sse(frame({ content: "partial" }))));
  assert.match(new TextDecoder().decode((await reader.read()).value), /partial/);
  controller.error(Object.assign(new Error("PRIVATE_PROMPT"), { statusCode: 502 }));
  await assert.rejects(reader.read(), (error) => error.statusCode === 502 && error.message === "Copilot stream failed.");
});

test("invalid UTF-8 fails without replacement characters or raw upstream details", async () => {
  const upstream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([0xc3, 0x28])); controller.close(); } });
  await assert.rejects(new Response(chatStreamToGemini(upstream, model)).text(), { statusCode: 502 });
});

test("cancelling output cancels a pending upstream read with the same reason", async () => {
  let cancelled;
  const upstream = new ReadableStream({ cancel(reason) { cancelled = reason; } }, { highWaterMark: 0 });
  const reader = chatStreamToGemini(upstream, model).getReader();
  const pending = reader.read();
  const reason = new Error("client disconnected");
  await reader.cancel(reason);
  assert.equal(cancelled, reason);
  assert.deepEqual(await pending, { done: true, value: undefined });
  assert.equal(upstream.locked, false);
});

test("cancelling before the first read releases the upstream reader", async () => {
  let cancelled = false;
  const upstream = new ReadableStream({ cancel() { cancelled = true; } });
  await chatStreamToGemini(upstream, model).cancel();
  assert.equal(cancelled, true);
  assert.equal(upstream.locked, false);
});
