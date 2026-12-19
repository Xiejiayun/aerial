import fs from "node:fs";
import { CONFIG_VERSION, DEFAULT_HOST, DEFAULT_PORT, DEFAULT_VERSIONS } from "./constants.js";
import { apiKeyPath, configPath, readJsonIfExists, writeJsonPrivate, writePrivateFile } from "./paths.js";
import { hashApiKey, randomApiKey, verifyApiKey } from "./crypto.js";
import { DEFAULT_EFFORT, normalizeEffort } from "./effort.js";

export function defaultConfig() {
  return {
    version: CONFIG_VERSION,
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    apiKeyHash: undefined,
    defaultModel: undefined,
    defaultEffort: DEFAULT_EFFORT,
    logLevel: "info",
    promptCacheRetention: "in_memory",
    promptCacheKey: "auto",
    versions: DEFAULT_VERSIONS
  };
}

export function readConfigFileStatus() {
  const file = configPath();
  if (!fs.existsSync(file)) return { file, exists: false, ok: true, value: undefined };
  try {
    const value = readJsonIfExists(file);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { file, exists: true, ok: false, error: "Expected a JSON object." };
    }
    return { file, exists: true, ok: true, value };
  } catch (err) {
    return { file, exists: true, ok: false, error: err.message };
  }
}

export function assertDirectConnection(stored = readConfigFileStatus().value) {
  if (process.env.AERIAL_UPSTREAM_PROXY?.trim() || stored?.upstreamProxyMode === "auto") {
    throw new Error(`Built-in upstream proxy support was removed. Before using a direct connection, unset AERIAL_UPSTREAM_PROXY and remove upstreamProxyMode, upstreamProxyEndpoint and upstreamProxySource from ${configPath()}. No upstream request was sent.`);
  }
}

export function loadStoredConfig({ strict = true } = {}) {
  const status = readConfigFileStatus();
  if (strict && !status.ok) {
    throw new Error(`Cannot read ${status.file} as a JSON object. Repair the file or run aerial config reset to replace it with defaults.`);
  }
  const stored = status.value ?? {};
  assertDirectConnection(stored);
  const { upstreamProxyMode, upstreamProxyEndpoint, upstreamProxySource, ...loaded } = stored;
  const defaults = defaultConfig();
  return {
    ...defaults,
    ...loaded,
    defaultEffort: normalizeEffort(loaded.defaultEffort) || DEFAULT_EFFORT,
    promptCacheRetention: loaded.promptCacheRetention ?? defaults.promptCacheRetention,
    promptCacheKey: loaded.promptCacheKey ?? defaults.promptCacheKey,
    versions: { ...DEFAULT_VERSIONS, ...(loaded.versions || {}) }
  };
}

export function loadConfig({ strict = false } = {}) {
  const config = loadStoredConfig({ strict });
  config.promptCacheRetention = process.env.AERIAL_PROMPT_CACHE_RETENTION ?? config.promptCacheRetention;
  config.promptCacheKey = process.env.AERIAL_PROMPT_CACHE_KEY ?? config.promptCacheKey;
  return config;
}

export function saveConfig(config) {
  writeJsonPrivate(configPath(), config);
}

export function readStoredApiKey() {
  if (!fs.existsSync(apiKeyPath())) return undefined;
  const apiKey = fs.readFileSync(apiKeyPath(), "utf8").trim();
  return apiKey || undefined;
}

function writeStoredApiKey(apiKey) {
  writePrivateFile(apiKeyPath(), `${apiKey}\n`);
}

export function ensureApiKey() {
  const config = loadStoredConfig();
  const envKey = process.env.AERIAL_API_KEY;
  if (envKey) {
    if (envKey !== envKey.trim()) {
      throw new Error("AERIAL_API_KEY contains leading or trailing whitespace. Correct it or unset it before retrying.");
    }
    config.apiKeyHash = hashApiKey(envKey);
    writeStoredApiKey(envKey);
    saveConfig(config);
    return { apiKey: envKey, config, created: false, source: "env" };
  }
  const storedKey = readStoredApiKey();
  if (storedKey) {
    if (!config.apiKeyHash || !verifyApiKey(storedKey, config.apiKeyHash)) {
      config.apiKeyHash = hashApiKey(storedKey);
      saveConfig(config);
    }
    return { apiKey: storedKey, config, created: false, source: "stored" };
  }
  const hadHash = Boolean(config.apiKeyHash);
  const apiKey = randomApiKey();
  config.apiKeyHash = hashApiKey(apiKey);
  writeStoredApiKey(apiKey);
  saveConfig(config);
  return { apiKey, config, created: true, source: hadHash ? "rotated" : "generated" };
}

export function validateLocalAuth(headers, config = loadConfig()) {
  const lowerHeaders = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  const authorization = lowerHeaders.authorization;
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : undefined;
  const apiKey = lowerHeaders["x-api-key"] || bearer;
  return verifyApiKey(apiKey, config.apiKeyHash);
}

export function requireConfigFile() {
  if (!fs.existsSync(configPath())) {
    throw new Error(`Aerial is not initialized. Run: aerial key generate`);
  }
}
