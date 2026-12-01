class GeminiResponseError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 502;
  }
}

function upstreamError(message = "Copilot returned an invalid Gemini response.") {
  return new GeminiResponseError(message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finishReason(reason) {
  const mapped = ({ stop: "STOP", tool_calls: "STOP", function_call: "STOP", length: "MAX_TOKENS", content_filter: "SAFETY" })[reason];
  return typeof mapped === "string" ? mapped : "OTHER";
}

function tokenUsage(usage) {
  if (usage == null) return undefined;
  if (!isObject(usage)) throw upstreamError();
  const result = {};
  for (const [source, target] of [
    [usage.prompt_tokens, "promptTokenCount"],
    [usage.completion_tokens, "candidatesTokenCount"],
    [usage.total_tokens, "totalTokenCount"],
    [usage.prompt_tokens_details?.cached_tokens, "cachedContentTokenCount"],
    [usage.completion_tokens_details?.reasoning_tokens, "thoughtsTokenCount"]
  ]) {
    if (source == null) continue;
    if (!Number.isSafeInteger(source) || source < 0) throw upstreamError();
    result[target] = source;
  }
  // OpenAI's completion count includes reasoning; Gemini counts it separately.
  if (result.candidatesTokenCount !== undefined && result.thoughtsTokenCount !== undefined) {
    result.candidatesTokenCount = Math.max(0, result.candidatesTokenCount - result.thoughtsTokenCount);
  }
  return Object.keys(result).length ? result : undefined;
}

function responseMetadata(payload, model) {
  const result = {};
  if (typeof payload.model === "string" && payload.model) result.modelVersion = payload.model;
  else if (model) result.modelVersion = model;
  if (typeof payload.id === "string" && payload.id) result.responseId = payload.id;
  const usage = tokenUsage(payload.usage);
  if (usage) result.usageMetadata = usage;
  return result;
}

function textParts(message, includeThoughts) {
  if (message.role !== undefined && message.role !== "assistant") throw upstreamError();
  if (message.function_call != null) throw upstreamError("Copilot returned an unsupported legacy function call.");
  const parts = [];
  if (message.reasoning_content != null) {
    if (typeof message.reasoning_content !== "string") throw upstreamError();
    if (includeThoughts && message.reasoning_content) parts.push({ text: message.reasoning_content, thought: true });
  }
  if (typeof message.content === "string") {
    if (message.content) parts.push({ text: message.content });
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!isObject(part) || part.type !== "text" || typeof part.text !== "string") throw upstreamError();
      if (part.text) parts.push({ text: part.text });
    }
  } else if (message.content != null) {
    throw upstreamError();
  }
  if (message.refusal != null) {
    if (typeof message.refusal !== "string") throw upstreamError();
    if (message.refusal) parts.push({ text: message.refusal });
  }
  return parts;
}

function thoughtSignature(call) {
  const signature = call.extra_content?.google?.thought_signature ?? call.thought_signature;
  if (signature != null && typeof signature !== "string") throw upstreamError();
  return signature;
}

function functionPart(call) {
  if (!isObject(call) || (call.type != null && call.type !== "function") || !isObject(call.function)) throw upstreamError();
  const { name, arguments: argumentsText } = call.function;
  if (typeof name !== "string" || !name) throw upstreamError();
  let args;
  try {
    args = argumentsText == null || argumentsText === "" ? {} : JSON.parse(argumentsText);
  } catch {
    throw upstreamError("Copilot returned invalid function call arguments.");
  }
  if (!isObject(args)) throw upstreamError("Copilot returned invalid function call arguments.");
  const functionCall = { name, args };
  if (call.id != null) {
    if (typeof call.id !== "string" || !call.id) throw upstreamError();
    functionCall.id = call.id;
  }
  const part = { functionCall };
  const signature = thoughtSignature(call);
  if (signature) part.thoughtSignature = signature;
  return part;
}

function candidateIndex(choice, fallback) {
  const index = choice.index ?? fallback;
  if (!Number.isSafeInteger(index) || index < 0) throw upstreamError();
  return index;
}

export function chatToGemini(payload, model, { includeThoughts = false } = {}) {
  if (!isObject(payload) || payload.error || !Array.isArray(payload.choices) || !payload.choices.length) throw upstreamError();
  const indexes = new Set();
  const candidates = payload.choices.map((choice, position) => {
    if (!isObject(choice) || !isObject(choice.message) || typeof choice.finish_reason !== "string") throw upstreamError();
    const index = candidateIndex(choice, position);
    if (indexes.has(index)) throw upstreamError();
    indexes.add(index);
    const hasContent = typeof choice.message.content === "string" || Array.isArray(choice.message.content);
    const hasRefusal = typeof choice.message.refusal === "string";
    const hasTools = Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.length > 0;
    if (choice.finish_reason === "stop" && !hasContent && !hasRefusal && !hasTools) throw upstreamError();
    const parts = textParts(choice.message, includeThoughts);
    if (choice.message.tool_calls != null) {
      if (!Array.isArray(choice.message.tool_calls)) throw upstreamError();
      parts.push(...choice.message.tool_calls.map(functionPart));
    }
    return {
      index,
      content: { role: "model", parts },
      finishReason: finishReason(choice.finish_reason)
    };
  });
  return { candidates, ...responseMetadata(payload, model) };
}

async function* sseEvents(reader) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let data = [];
  let event = "";
  while (true) {
    const { value, done } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    while (buffer.length) {
      const newline = buffer.search(/[\r\n]/);
      if (newline < 0 && !done) break;
      if (!done && newline === buffer.length - 1 && buffer[newline] === "\r") break;
      const line = newline < 0 ? buffer : buffer.slice(0, newline);
      buffer = newline < 0 ? "" : buffer.slice(newline + (buffer[newline] === "\r" && buffer[newline + 1] === "\n" ? 2 : 1));
      if (!line) {
        if (data.length || event === "error") yield { event, data: data.join("\n") };
        data = [];
        event = "";
      } else {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const fieldValue = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "data") data.push(fieldValue);
        else if (field === "event") event = fieldValue;
      }
    }
    if (done) {
      if (data.length || event === "error") yield { event, data: data.join("\n") };
      return;
    }
  }
}

function appendToolDelta(state, delta) {
  if (!isObject(delta) || (delta.type != null && delta.type !== "function")) throw upstreamError();
  if (delta.index != null && (!Number.isSafeInteger(delta.index) || delta.index < 0)) throw upstreamError();
  if (delta.id != null && (typeof delta.id !== "string" || !delta.id)) throw upstreamError();
  const byIndex = delta.index == null ? undefined : state.tools.find((tool) => tool.index === delta.index);
  const byId = delta.id == null ? undefined : state.tools.find((tool) => tool.id === delta.id);
  if (byIndex && byId && byIndex !== byId) throw upstreamError();
  let call = byIndex || byId;
  if (!call && delta.index == null && delta.id == null) {
    if (state.tools.length !== 1) throw upstreamError();
    call = state.tools[0];
  }
  if (!call) {
    call = { index: delta.index, type: "function", function: { name: "", arguments: "" } };
    state.tools.push(call);
  }
  if (delta.index != null) {
    if (call.index != null && call.index !== delta.index) throw upstreamError();
    call.index = delta.index;
  }
  if (delta.id != null) {
    if (call.id && call.id !== delta.id) throw upstreamError();
    call.id = delta.id;
  }
  if (delta.function != null) {
    if (!isObject(delta.function)) throw upstreamError();
    for (const field of ["name", "arguments"]) {
      if (delta.function[field] == null) continue;
      if (typeof delta.function[field] !== "string") throw upstreamError();
      call.function[field] += delta.function[field];
    }
  }
  const signature = thoughtSignature(delta);
  if (signature != null) {
    if (call.thought_signature && call.thought_signature !== signature) throw upstreamError();
    call.thought_signature = signature;
  }
}

async function* geminiChunks(reader, model, includeThoughts) {
  const choices = new Map();
  let metadata = { modelVersion: model };
  for await (const event of sseEvents(reader)) {
    if (event.event === "error") throw upstreamError("Copilot reported a streaming error.");
    if (!event.data) continue;
    if (event.data.trim() === "[DONE]") {
      if (!choices.size || [...choices.values()].some((choice) => !choice.finished)) {
        throw upstreamError("Copilot stream ended before completion.");
      }
      return;
    }
    let payload;
    try { payload = JSON.parse(event.data); } catch { throw upstreamError("Copilot returned malformed streaming data."); }
    if (!isObject(payload) || payload.error || !Array.isArray(payload.choices)) throw upstreamError("Copilot returned invalid streaming data.");
    const currentMetadata = responseMetadata(payload, metadata.modelVersion);
    metadata = { ...metadata, ...currentMetadata };
    const candidates = [];
    const indexes = new Set();
    for (let position = 0; position < payload.choices.length; position++) {
      const choice = payload.choices[position];
      if (!isObject(choice) || !isObject(choice.delta)) throw upstreamError();
      const index = candidateIndex(choice, position);
      if (indexes.has(index)) throw upstreamError();
      indexes.add(index);
      let state = choices.get(index);
      if (!state) {
        state = { tools: [], finished: false };
        choices.set(index, state);
      }
      if (state.finished) throw upstreamError("Copilot sent data after a completed candidate.");
      const parts = textParts(choice.delta, includeThoughts);
      if (choice.delta.tool_calls != null) {
        if (!Array.isArray(choice.delta.tool_calls)) throw upstreamError();
        for (const tool of choice.delta.tool_calls) appendToolDelta(state, tool);
      }
      const candidate = { index, content: { role: "model", parts } };
      if (choice.finish_reason != null) {
        if (typeof choice.finish_reason !== "string") throw upstreamError();
        state.tools.sort((left, right) => (left.index ?? 0) - (right.index ?? 0));
        parts.push(...state.tools.map(functionPart));
        candidate.finishReason = finishReason(choice.finish_reason);
        state.finished = true;
      }
      if (parts.length || state.finished) candidates.push(candidate);
    }
    if (candidates.length || currentMetadata.usageMetadata) {
      yield { ...(candidates.length ? { candidates } : {}), ...metadata };
    }
  }
  throw upstreamError("Copilot stream ended before completion.");
}

export function chatStreamToGemini(body, model, { sse = true, includeThoughts = false } = {}) {
  if (!body || typeof body.getReader !== "function") throw upstreamError();
  const reader = body.getReader();
  const encoder = new TextEncoder();
  let closed = false;
  async function* output() {
    let first = true;
    try {
      for await (const chunk of geminiChunks(reader, model, includeThoughts)) {
        yield encoder.encode(sse ? `data: ${JSON.stringify(chunk)}\n\n` : `${first ? "[" : ","}${JSON.stringify(chunk)}`);
        first = false;
      }
      if (!sse) yield encoder.encode(first ? "[]" : "]");
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  const iterator = output();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (closed) return;
        if (done) {
          closed = true;
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        if (closed) return;
        closed = true;
        controller.error(error instanceof GeminiResponseError ? error : upstreamError("Copilot stream failed."));
      }
    },
    async cancel(reason) {
      closed = true;
      await reader.cancel(reason).catch(() => {});
      await iterator.return().catch(() => {});
      reader.releaseLock();
    }
  }, { highWaterMark: 0 });
}
