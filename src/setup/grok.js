import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";
import { ensureApiKey, loadConfig } from "../shared/config.js";
import { grokConfigFile } from "../shared/paths.js";
import { localBaseUrl } from "../shared/urls.js";
import { codexAuthCommand } from "./auth-helper.js";
import { backupIfExists, backupPathsFor } from "./backups.js";
import { takeoverPath, writeClientTakeover } from "./takeover.js";
import { setTomlValue } from "./toml.js";

const profile = "aerial-grok";
export const isGrokModel = model => typeof model === "string" && /^grok-[a-z0-9][a-z0-9._-]*$/i.test(model);

export function parseGrokConfig(text) {
  try { return parseToml(text); } catch { throw new Error("Invalid Grok TOML configuration."); }
}

const conflictingKey = entry => entry && ["api_key", "env_key", "extra_headers", "api_base_url", "env_http_headers"].some(key => Object.hasOwn(entry, key));

export function checkGrokSetup() {
  const config = loadConfig();
  if (!["127.0.0.1", "::1", "localhost"].includes(config.host) || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new Error("Grok setup requires an Aerial loopback host and valid local port.");
  }
  const file = grokConfigFile();
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const doc = parseGrokConfig(original || "");
  if (!fs.existsSync(takeoverPath(file)) && (doc.model?.[profile] !== undefined || doc.auth_provider?.[profile] !== undefined || doc.models?.default === profile)) {
    throw new Error("Grok configuration already uses the reserved name aerial-grok. Rename that entry or recover the original Aerial journal before setup.");
  }
  const entry = doc.model?.[profile];
  if (conflictingKey(entry)) {
    throw new Error("Conflicting credentials or endpoint overrides in model.aerial-grok. Remove them before setup.");
  }
  return { file, original, doc, baseUrl: localBaseUrl(config, "/v1") };
}

export function setupGrok({ model, effort } = {}) {
  if (!isGrokModel(model)) throw new Error("Grok CLI setup requires a Grok model ID (grok-*).");
  const { file, original, doc, baseUrl } = checkGrokSetup();
  const { command, args } = codexAuthCommand();
  const entry = {
    ...doc.model?.[profile],
    model,
    name: "Grok via Aerial",
    base_url: baseUrl,
    api_backend: "responses",
    auth_provider: profile,
    supports_backend_search: false
  };
  if (effort) {
    entry.supports_reasoning_effort = true;
    entry.reasoning_effort = effort;
  } else {
    delete entry.supports_reasoning_effort;
    delete entry.reasoning_effort;
  }
  let next = setTomlValue(original || "", ["models", "default"], profile);
  next = setTomlValue(next, ["model", profile], entry);
  next = setTomlValue(next, ["auth_provider", profile], { ...doc.auth_provider?.[profile], command, args, timeout_secs: 5 });
  ensureApiKey();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const backup = backupIfExists(file);
  writeClientTakeover({ target: "grok", file, original, next, backups: backupPathsFor(file) });
  return { file, model, effort, backup };
}

export function grokStatus() {
  const file = grokConfigFile();
  const result = { target: "grok", file, backups: backupPathsFor(file) };
  if (!fs.existsSync(file)) return { ...result, state: "missing" };
  try {
    const doc = parseToml(fs.readFileSync(file, "utf8"));
    const entry = doc.model?.[profile];
    const auth = doc.auth_provider?.[profile];
    const helper = codexAuthCommand();
    if (doc.models?.default !== profile && !entry?.auth_provider && !auth) return { ...result, state: "other" };
    const managed = doc.models?.default === profile && isGrokModel(entry?.model) && entry.base_url === localBaseUrl(loadConfig(), "/v1")
      && !conflictingKey(entry) && entry.api_backend === "responses" && entry.auth_provider === profile && auth?.command === helper.command && isDeepStrictEqual(auth.args, helper.args);
    return { ...result, state: managed ? "aerial" : "aerial-drift", model: entry?.model, effort: entry?.reasoning_effort };
  } catch { return { ...result, state: "invalid", error: "Could not read Grok configuration as TOML." }; }
}
