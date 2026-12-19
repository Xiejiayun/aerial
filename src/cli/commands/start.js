import { once } from "node:events";
import { ensureApiKey, loadConfig } from "../../shared/config.js";
import { localBaseUrl } from "../../shared/urls.js";
import { startServer } from "../../proxy/server.js";
import { argValue, parseConfigHost, parseConfigPort } from "../helpers.js";

export async function runStartCli(args) {
  const config = loadConfig();
  const host = parseConfigHost(argValue(args, "--host") || config.host);
  const port = parseConfigPort(argValue(args, "--port") || config.port);
  ensureApiKey();
  try {
    await once(startServer({ host, port }), "listening");
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    throw new Error(`Cannot start Aerial: ${localBaseUrl({ host, port })} is already in use (EADDRINUSE). Check for a running instance or retry with aerial start --port <free-port>.`, { cause: error });
  }
}
