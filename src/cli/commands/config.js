import { defaultConfig, loadConfig, loadStoredConfig, saveConfig } from "../../shared/config.js";
import { configPath } from "../../shared/paths.js";
import { assertValidEffort } from "../../shared/effort.js";
import { parseConfigHost, parseConfigPort } from "../helpers.js";

export function runConfigCli(subcommand, rest) {
  if (subcommand === "reset") {
    saveConfig(defaultConfig());
    console.log(`Reset Aerial config: ${configPath()}`);
    return;
  }
  if (subcommand === "set") {
    const config = loadStoredConfig();
    const [key, value] = rest;
    if (!key || value === undefined) throw new Error("Usage: aerial config set <key> <value>");
    if (!["host", "port", "defaultModel", "defaultEffort", "logLevel", "promptCacheRetention", "promptCacheKey"].includes(key)) throw new Error(`Unsupported config key: ${key}`);
    if (key === "promptCacheRetention" && !["in_memory", "24h", "off"].includes(value)) throw new Error("promptCacheRetention must be one of: in_memory, 24h, off");
    if (key === "promptCacheKey" && !value.trim()) throw new Error("promptCacheKey must be auto, off, or a non-empty string");
    if (key === "host") config.host = parseConfigHost(value);
    else if (key === "port") config.port = parseConfigPort(value);
    else if (key === "defaultEffort") config.defaultEffort = assertValidEffort(value);
    else config[key] = value;
    saveConfig(config);
    if (key === "logLevel") {
      console.warn("Saved logLevel for compatibility. It does not filter events. Use AERIAL_DEBUG=1 for one-shot CLI events or AERIAL_LOG_FILE for file logging.");
    }
    return;
  }
  console.log(JSON.stringify(loadConfig({ strict: true }), null, 2));
}
