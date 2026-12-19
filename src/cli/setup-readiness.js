import { spawnSync } from "node:child_process";
import { ensureApiKey, loadConfig } from "../shared/config.js";
import { codexAuthCommand } from "../setup/auth-helper.js";
import { isUnsupportedPlatform } from "../service/platform.js";
import { localBaseUrl } from "../shared/urls.js";
import { readJsonSafely } from "../shared/utils.js";
import { errorDetail, proxyRestartHint, requestFailure } from "./errors.js";
import { isConversationResponse } from "./helpers.js";

export async function verifySetupReadiness({ route, model, effort, fetchImpl = globalThis.fetch, run = spawnSync, platform = process.platform } = {}) {
  const config = loadConfig();
  const base = localBaseUrl(config);
  let health;
  try {
    const response = await fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(3000) });
    health = await readJsonSafely(response);
    if (!response.ok || health?.service !== "aerial" || health?.ok !== true) throw new Error("The configured port is not serving a healthy Aerial proxy.");
  } catch (error) {
    const start = isUnsupportedPlatform(platform) ? "aerial start in another terminal" : "aerial service install";
    throw new Error(`Aerial is not ready at ${base}: ${errorDetail(error)}\nRun ${start}, then rerun setup. Client configuration was not changed. Use --configure-only with --model only for deliberate offline configuration.`);
  }
  ensureApiKey();
  const helper = codexAuthCommand();
  const keyResult = run(helper.command, helper.args, { encoding: "utf8", windowsHide: true, timeout: helper.timeout_ms, env: process.env });
  const key = keyResult.stdout?.trim();
  if (keyResult.status !== 0 || !key) throw new Error("The generated Aerial key helper failed. Run aerial key generate and retry setup. Client configuration was not changed.");
  const messages = route === "messages";
  const gemini = route === "gemini";
  const payload = gemini
    ? { contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }], generationConfig: { maxOutputTokens: 128, thinkingConfig: effort ? { thinkingLevel: effort.toUpperCase() } : { thinkingBudget: -1 } } }
    : messages
    ? { model, max_tokens: 16, messages: [{ role: "user", content: "Reply with OK." }], ...(effort ? { thinking: { type: "adaptive" }, output_config: { effort } } : {}) }
    : { model, input: "Reply with OK.", max_output_tokens: 16, store: false, ...(effort ? { reasoning: { effort } } : {}) };
  let response, body;
  try {
    const endpoint = gemini ? `/v1beta/models/${encodeURIComponent(model)}:generateContent` : `/v1/${messages ? "messages" : "responses"}`;
    response = await fetchImpl(`${base}${endpoint}`, {
      method: "POST", signal: AbortSignal.timeout(30000),
      headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...(messages ? { "anthropic-version": "2023-06-01" } : {}) },
      body: JSON.stringify(payload)
    });
    body = await readJsonSafely(response);
  } catch (error) {
    throw requestFailure("Setup route verification failed; client configuration was not changed", undefined, error);
  }
  if (!response.ok || body?.error || body?.status === "failed") {
    const localAuth = response.status === 401 && /Aerial API key/i.test(errorDetail(body));
    throw requestFailure("Setup route verification failed; client configuration was not changed", response.status, body, { localAuth, platform });
  }
  const valid = gemini
    ? Array.isArray(body?.candidates) && body.candidates.some(candidate => candidate.content?.role === "model" && candidate.content?.parts?.some(part => typeof part.text === "string" && part.text.trim()) && candidate.finishReason === "STOP")
    : isConversationResponse(route, body);
  if (!valid) {
    throw new Error(`Setup route verification received an invalid API response. ${proxyRestartHint(platform, { reinstall: true })} Client configuration was not changed.`);
  }
  return { verified: true, localProxy: true, authHelper: true, upstreamRoute: route, model };
}
