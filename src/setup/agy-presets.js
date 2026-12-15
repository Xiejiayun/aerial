import { spawnSync } from "node:child_process";
import { normalizeAgyEffort } from "../shared/effort.js";

export function readAgyPresets(run = spawnSync) {
  const result = run("agy", ["--settings", JSON.stringify({ modelProvider: "gemini" }), "models"], {
    encoding: "utf8", windowsHide: true, timeout: 10000,
    env: { ...process.env, GEMINI_API_KEY: "local-preset-discovery", GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:1" }
  });
  if (result.status !== 0) throw new Error("Could not list native Gemini presets. Install agy, verify it is on PATH, and retry setup.");
  const presets = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^(gemini-[a-z0-9][a-z0-9._-]*)-(low|medium|high|xhigh)\t+([^\t\r\n]+)$/.exec(line.trim());
    if (match) presets.push({ model: match[1], effort: match[2], label: match[3] });
  }
  if (!presets.length) throw new Error("agy did not list any compatible Gemini reasoning presets. Check your agy version or use session-specific settings.");
  return presets;
}

export function agySetupChoices(presets, catalog) {
  const models = catalog ?? [...new Set(presets.map(preset => preset.model))].map(id => ({ id }));
  return models.flatMap(model => {
    const advertised = model.supportedEfforts?.map(normalizeAgyEffort);
    const supportedEfforts = presets.filter(preset => preset.model === model.id && (!catalog || advertised?.includes(preset.effort)))
      .map(preset => preset.effort);
    return supportedEfforts.length ? [{ ...model, supportedEfforts }] : [];
  });
}
