import { DEFAULT_ANTHROPIC_VERSION } from "../shared/constants.js";
import { getCopilotToken } from "../shared/auth.js";
import { logEvent } from "../shared/log.js";
import { catalogFallback } from "../shared/abort.js";
import { isResponsesWebSocketOptIn, proxyResponsesWebSocket, shouldUseResponsesWebSocket } from "./responses-websocket.js";
import { annotateModelsResponse } from "./models.js";
import { upstreamHeaders } from "./headers.js";
import { withAnthropicDefaults, withOpenAIDefaults } from "./effort-routing.js";
import {
  cacheRequestFields,
  createSseCacheObserver,
  hasExplicitCacheRequest,
  responseHasVision,
  responseInitiator
} from "./cache-telemetry.js";
import { fetchModelsCatalogForCopilot, proxyFetch } from "./transport.js";
import { estimateInputTokens } from "./token-estimate.js";
import { responsesToolReplayCache } from "./tool-replay.js";

function responseModelFromCatalog(modelId, models) {
  return models.find((model) => model.id === modelId);
}

export async function proxyModels(request) {
  const upstreamRequest = new Request(request.url, { method: "GET", headers: request.headers, signal: request.signal });
  return annotateModelsResponse(await proxyFetch("/models", upstreamRequest));
}

function jsonObjectRoute(handler) {
  return async request => {
    request.signal.throwIfAborted();
    let payload;
    try {
      payload = await request.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    request.signal.throwIfAborted();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return Response.json({ error: { type: "invalid_request_error", message: "Expected a JSON object." } }, { status: 400 });
    }
    return handler(payload, request);
  };
}

export const proxyResponses = jsonObjectRoute(async (input, request) => {
  const loadModels = () => fetchModelsCatalogForCopilot({ signal: request.signal });
  const replay = responsesToolReplayCache.prepare(input);
  const payload = await withOpenAIDefaults(replay.payload, loadModels);
  request.signal.throwIfAborted();

  if (payload?.stream && isResponsesWebSocketOptIn()) {
    const models = await loadModels().catch(catalogFallback);
    request.signal.throwIfAborted();
    const model = models ? responseModelFromCatalog(payload.model, models) : undefined;
    if (shouldUseResponsesWebSocket(payload, model)) {
      const requestCache = cacheRequestFields(payload);
      if (hasExplicitCacheRequest(requestCache)) logEvent("cache_request", { route: "/responses", ...requestCache });
      const token = await getCopilotToken({ signal: request.signal });
      const initiator = responseInitiator(payload);
      const headers = upstreamHeaders(token, {
        accept: "text/event-stream",
        "content-type": request.headers.get("content-type") || "application/json",
        ...(responseHasVision(payload) ? { "copilot-vision-request": "true" } : {})
      });
      logEvent("responses_websocket", { model: payload.model });
      const response = await proxyResponsesWebSocket(payload, headers, { initiator, signal: request.signal });
      if (!response.body) return response;
      const observer = createSseCacheObserver("/responses", requestCache, {
        requestId: headers["x-request-id"],
        onResponsePayload: replay.onResponsePayload
      });
      return new Response(response.body.pipeThrough(observer), { status: response.status, headers: response.headers });
    }
    logEvent("responses_websocket_skip", {
      model: payload.model,
      reason: !model ? "model_unknown" : "model_no_ws_endpoint"
    });
  }

  return proxyFetch("/responses", request, { jsonPayload: payload, onResponsePayload: replay.onResponsePayload });
});

export const proxyMessages = jsonObjectRoute(async (input, request) => {
  const extraHeaders = {
    "anthropic-version": request.headers.get("anthropic-version") || DEFAULT_ANTHROPIC_VERSION
  };
  const beta = request.headers.get("anthropic-beta");
  if (beta) extraHeaders["anthropic-beta"] = beta;
  const payload = await withAnthropicDefaults(input, () => fetchModelsCatalogForCopilot({ signal: request.signal }));
  return proxyFetch("/v1/messages", request, { extraHeaders, jsonPayload: payload });
});

export const proxyChatCompletions = jsonObjectRoute(async (input, request) => {
  let payload = await withOpenAIDefaults(input, () => fetchModelsCatalogForCopilot({ signal: request.signal }));
  if (payload.max_tokens !== undefined && payload.max_completion_tokens === undefined) {
    const { max_tokens, ...rest } = payload;
    payload = { ...rest, max_completion_tokens: max_tokens };
  }
  return proxyFetch("/chat/completions", request, { jsonPayload: payload });
});

export const localCountTokens = jsonObjectRoute(payload =>
  Response.json({ input_tokens: estimateInputTokens(payload) }, { headers: { "x-aerial-token-count": "estimate" } })
);
