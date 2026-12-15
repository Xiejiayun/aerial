export const nativePresetRows = [
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
  "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
  "gemini-4-neon-low\tGemini 4 Neon (Low)",
  "gemini-4-carbon-high\tGemini 4 Carbon (High)",
  "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
  "gemini-future-high\tFuture display label",
  "gemini-local-only-low\tLocal only"
].join("\r\n");

export const runAgyModels = () => ({ status: 0, stdout: nativePresetRows });
