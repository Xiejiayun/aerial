import { copyResponseHeaders } from "./headers.js";
import { supportedReasoningEfforts } from "./model-catalog.js";

export function aerialSupportForModel(model) {
  const endpoints = Array.isArray(model.supported_endpoints) ? model.supported_endpoints : [];
  const routes = [];
  const notes = [];
  if (endpoints.includes("/responses")) routes.push("responses");
  if (endpoints.includes("ws:/responses")) routes.push("responses_websocket");
  if (endpoints.includes("/v1/messages")) routes.push("messages");
  if (endpoints.includes("/chat/completions")) routes.push("chat");
  if (endpoints.includes("/v1/images/generations")) routes.push("image_generation");
  if (endpoints.includes("/v1/images/edits")) routes.push("image_edit");
  if (model.capabilities?.type === "embeddings") notes.push("embeddings_not_implemented");
  if (routes.length === 0 && notes.length === 0) notes.push("no_supported_endpoint_advertised");
  return {
    supported: routes.length > 0,
    routes,
    notes
  };
}

export async function annotateModelsResponse(response) {
  if (!response.ok) return response;
  const headers = copyResponseHeaders(response);
  headers.set("content-type", "application/json");
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (payload?.error || !Array.isArray(payload?.data) || payload.data.some(model => typeof model?.id !== "string" || !model.id.trim())) {
    return Response.json({ error: { type: "upstream_error", message: "Copilot returned an invalid model catalog." } }, { status: 502, headers });
  }
  return Response.json({
    ...payload,
    data: payload.data.map((model) => ({ ...model, aerial: aerialSupportForModel(model) }))
  }, { status: response.status, headers });
}

export function aerialRoutes(model) {
  return Array.isArray(model?.aerial?.routes) ? model.aerial.routes : [];
}

export function modelsForRoute(models, route) {
  return models
    .filter((model) => typeof model?.id === "string" && aerialRoutes(model).includes(route === "gemini" ? "chat" : route)
      && (route !== "gemini" || /^gemini-/i.test(model.id)))
    .map((model) => {
      const supportedEfforts = supportedReasoningEfforts(model);
      return {
        id: model.id,
        routes: aerialRoutes(model),
        notes: model.aerial?.notes || [],
        ...(supportedEfforts.length ? { supportedEfforts } : {})
      };
    });
}

export function usageSummary(payload) {
  const usage = payload?.usage || payload?.response?.usage || {};
  return {
    input: usage.input_tokens ?? usage.prompt_tokens,
    output: usage.output_tokens ?? usage.completion_tokens,
    cached: usage.input_tokens_details?.cached_tokens
      ?? usage.prompt_tokens_details?.cached_tokens
      ?? usage.cache_read_input_tokens
  };
}
