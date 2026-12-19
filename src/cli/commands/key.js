import { ensureApiKey } from "../../shared/config.js";

export function runKeyCli(subcommand) {
  if (subcommand === "generate") {
    const { created, source } = ensureApiKey();
    if (source === "env") {
      console.log("Local Aerial key from AERIAL_API_KEY stored privately.");
    } else if (!created) {
      console.log("Aerial API key already configured.");
    } else if (source === "rotated") {
      console.log("Previous local Aerial key unavailable. Replacement key generated and stored privately.");
    } else {
      console.log("Local Aerial key generated and stored privately.");
    }
    return true;
  }
  if (subcommand === "print") {
    const result = ensureApiKey();
    if (result.apiKey) console.log(result.apiKey);
    else throw new Error("Raw API key is not available. Run: aerial key generate");
    return true;
  }
  return false;
}
