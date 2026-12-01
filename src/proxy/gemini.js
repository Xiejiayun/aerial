import { readGitHubToken } from "../shared/auth.js";
import { proxyFetch } from "./transport.js";
import { copyResponseHeaders } from "./headers.js";
import { estimateInputTokens } from "./token-estimate.js";
import { geminiToChat } from "./gemini-request.js";
import { chatToGemini, chatStreamToGemini } from "./gemini-response.js";

const STATUS_NAMES = {
  400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED",
  404: "NOT_FOUND", 405: "UNIMPLEMENTED", 413: "RESOURCE_EXHAUSTED",
  429: "RESOURCE_EXHAUSTED", 499: "CANCELLED", 500: "INTERNAL",
  501: "UNIMPLEMENTED", 502: "INTERNAL", 503: "UNAVAILABLE", 504: "DEADLINE_EXCEEDED"
};

export function isGeminiPath(pathname) {
  return /^\/v1beta\/models(?:\/|$)/.test(pathname) || /^\/v1\/models\//.test(pathname);
}

// Gemini SDKs use x-goog-api-key; the REST API also accepts ?key=.
// Normalize only these routes so existing clients retain their auth contract.
export function geminiAuthHeaders(headers, url) {
  return {
    ...headers,
    "x-api-key": headers["x-api-key"] || headers["x-goog-api-key"] || new URL(url, "http://localhost").searchParams.get("key") || undefined
  };
}

export function geminiError(code, message, headers) {
  return Response.json({ error: { code, message, status: STATUS_NAMES[code] || "UNKNOWN" } }, { status: code, headers: setContentType(new Headers(headers), "application/json") });
}

function upstreamError(code, headers) {
  if (code < 400 || code > 599) code = 502;
  const messages = {
    401: "Copilot authentication failed. Run aerial login --force.",
    403: "Copilot denied access. Check your subscription and model permissions.",
    404: "The requested Gemini model is not available from Copilot.",
    429: "Copilot rate limit exceeded. Retry later."
  };
  return geminiError(code, messages[code] || "Copilot could not complete the Gemini request.", headers);
}

function supportsGemini(model) {
  return /^gemini-/i.test(model?.id || "") && Array.isArray(model.supported_endpoints) && model.supported_endpoints.includes("/chat/completions");
}

function nativeModel(model) {
  const limits = model.capabilities?.limits;
  return {
    name: `models/${model.id}`,
    baseModelId: model.id,
    displayName: model.name || model.id,
    ...(limits?.max_prompt_tokens ? { inputTokenLimit: limits.max_prompt_tokens } : {}),
    ...(limits?.max_output_tokens ? { outputTokenLimit: limits.max_output_tokens } : {}),
    supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"]
  };
}

async function copilotModels(request) {
  const upstream = await proxyFetch("/models", new Request(request.url, { method: "GET", signal: request.signal }));
  const headers = copyResponseHeaders(upstream);
  if (!upstream.ok) {
    await upstream.body?.cancel();
    return { error: upstreamError(upstream.status, headers) };
  }
  let payload;
  try { payload = await upstream.json(); } catch { return { error: geminiError(502, "Copilot returned an invalid model catalog.", headers) }; }
  if (!Array.isArray(payload?.data)) return { error: geminiError(502, "Copilot returned an invalid model catalog.", headers) };
  return { models: payload.data.filter(supportsGemini), headers };
}

async function listModels(request) {
  const catalog = await copilotModels(request);
  if (catalog.error) return catalog.error;
  const models = catalog.models.map(nativeModel);
  const url = new URL(request.url);
  const rawPageSize = url.searchParams.get("pageSize");
  const rawPageToken = url.searchParams.get("pageToken");
  if ((rawPageSize !== null && !/^[1-9]\d{0,3}$/.test(rawPageSize)) ||
      (rawPageToken !== null && !/^\d+$/.test(rawPageToken))) {
    return geminiError(400, "pageSize must be a positive integer and pageToken must be a returned offset.");
  }
  const start = Number(rawPageToken || 0);
  const size = Math.min(Number(rawPageSize || 1000), 1000);
  if (!Number.isSafeInteger(start) || start > models.length) return geminiError(400, "Invalid pageToken.");
  return Response.json({
    models: models.slice(start, start + size),
    ...(start + size < models.length ? { nextPageToken: String(start + size) } : {})
  }, { headers: setContentType(catalog.headers, "application/json") });
}

export async function proxyGemini(request) {
  try {
    return await handleGemini(request);
  } catch (error) {
    request.signal.throwIfAborted();
    if (error.name === "AbortError") throw error;
    if (error.aerialUpstreamStatus) return upstreamError(error.aerialUpstreamStatus);
    if (error.statusCode === 400) return geminiError(400, error.message);
    return geminiError(error.statusCode === 502 ? 502 : 503, "The Gemini gateway could not complete the request.");
  }
}

async function handleGemini(request) {
  const url = new URL(request.url);
  if (url.pathname === "/v1beta/models") {
    if (request.method !== "GET") return geminiError(405, "Use GET to list models.");
    if (!readGitHubToken()) return geminiError(401, "GitHub login required. Run aerial login.");
    return listModels(request);
  }
  const route = /^\/(?:v1beta|v1)\/models\/([A-Za-z0-9._-]+)(?::([A-Za-z]+))?$/.exec(url.pathname);
  if (!route) return geminiError(404, "Unknown Gemini API route.");
  const [, modelId, method] = route;
  if (!/^gemini-/i.test(modelId)) return geminiError(404, "Only Copilot Gemini chat models are available on this API.");
  if (method ? request.method !== "POST" : request.method !== "GET") return geminiError(405, "Unsupported HTTP method.");
  if (method && !["generateContent", "streamGenerateContent", "countTokens"].includes(method)) return geminiError(501, "This Gemini method is not supported by Copilot.");

  let chat;
  let includeThoughts = false;
  if (method) {
    let payload;
    try { payload = await request.json(); } catch { return geminiError(400, "Expected a JSON request object."); }
    if (method === "countTokens" && payload?.generateContentRequest) {
      payload = { ...payload.generateContentRequest };
      if (payload.model && payload.model !== modelId && payload.model !== `models/${modelId}`) return geminiError(400, "The request model must match the URL model.");
      delete payload.model;
    }
    includeThoughts = payload?.generationConfig?.thinkingConfig?.includeThoughts === true;
    chat = geminiToChat(payload, { model: modelId, stream: method === "streamGenerateContent" });
    if (method === "countTokens") {
      return Response.json({ totalTokens: estimateInputTokens(chat) }, { headers: { "x-aerial-token-count": "estimate" } });
    }
  }
  if (!readGitHubToken()) return geminiError(401, "GitHub login required. Run aerial login.");
  const catalog = await copilotModels(request);
  if (catalog.error) return catalog.error;
  const model = catalog.models.find(entry => entry.id === modelId);
  if (!model) return geminiError(404, "The requested Gemini chat model is not available from Copilot.");
  if (!method) return Response.json(nativeModel(model));
  const efforts = model.capabilities?.supports?.reasoning_effort;
  if (chat.reasoning_effort && Array.isArray(efforts) && !efforts.includes(chat.reasoning_effort)) {
    return geminiError(400, "This Copilot model does not support the requested thinking setting. Use thinkingBudget: -1 for the model default or a supported thinkingLevel.");
  }

  if (method === "streamGenerateContent" && url.searchParams.has("alt") && url.searchParams.get("alt") !== "sse" && url.searchParams.get("alt") !== "json") {
    return geminiError(400, "streamGenerateContent supports alt=sse or alt=json.");
  }
  const upstreamRequest = new Request(request.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: chat.stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify(chat), signal: request.signal
  });
  const hasImages = chat.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === "image_url"));
  const upstream = await proxyFetch("/chat/completions", upstreamRequest, {
    extraHeaders: hasImages ? { "copilot-vision-request": "true" } : {}, observeCache: false
  });
  const headers = copyResponseHeaders(upstream);
  if (!upstream.ok) {
    await upstream.body?.cancel();
    return upstreamError(upstream.status, headers);
  }
  if (!chat.stream) {
    let payload;
    try { payload = await upstream.json(); } catch { return geminiError(502, "Copilot returned invalid JSON.", headers); }
    return Response.json(chatToGemini(payload, modelId, { includeThoughts }), { headers: setContentType(headers, "application/json") });
  }
  if (!upstream.body || !upstream.headers.get("content-type")?.includes("text/event-stream")) {
    await upstream.body?.cancel();
    return geminiError(502, "Copilot did not return a streaming response.", headers);
  }
  const sse = url.searchParams.get("alt") === "sse";
  setContentType(headers, sse ? "text/event-stream" : "application/json");
  headers.set("cache-control", "no-cache");
  return new Response(chatStreamToGemini(upstream.body, modelId, { sse, includeThoughts }), { headers });
}

function setContentType(headers, type) {
  headers.set("content-type", type);
  return headers;
}
