import readline from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { proxyModels } from "../proxy/index.js";
import { readJsonSafely } from "../shared/utils.js";
import { modelsForRoute } from "../proxy/models.js";
import { codexStatus, claudeStatus } from "../setup/clients.js";
import { grokStatus, isGrokModel } from "../setup/grok.js";
import { agyStatus } from "../setup/agy.js";
import { claudeSetupEfforts, resolveClaudeSetupEffort } from "../setup/claude-model.js";
import { requestFailure } from "./errors.js";
import {
  AGY_EFFORT_VALUES,
  CODEX_EFFORT_VALUES,
  DEFAULT_EFFORT,
  EFFORT_VALUES,
  assertValidCodexEffort,
  assertValidCatalogEffort,
  assertValidEffort,
  normalizeCodexEffort,
  normalizeAgyEffort,
  normalizeEffort,
  resolveClaudeEffort,
  resolveCodexEffort
} from "../shared/effort.js";

export { modelsForRoute } from "../proxy/models.js";
export {
  AGY_EFFORT_VALUES,
  CODEX_EFFORT_VALUES,
  DEFAULT_EFFORT,
  EFFORT_VALUES,
  assertValidCodexEffort,
  assertValidAgyEffort,
  assertValidEffort,
  normalizeCodexEffort,
  normalizeAgyEffort,
  normalizeEffort,
  resolveClaudeEffort,
  resolveCodexEffort
} from "../shared/effort.js";

const MAX_LISTED_MODELS = 20;
const GPT_VERSION_RE = /^gpt-(\d+)(?:\.(\d+))?/i;
const STABLE_GPT_RE = /^gpt-\d+(?:\.\d+)?$/i;
const CODEX_EFFORT_USAGE = "<minimal|low|medium|high|xhigh|max|ultra>";
const CLAUDE_EFFORT_USAGE = "<low|medium|high|xhigh|max|ultracode>";
const AGY_EFFORT_USAGE = "<low|medium|high|xhigh>";

const CLEAR_LINE = "\x1b[2K";
const CURSOR_UP = "\x1b[1A";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

const MAX_VISIBLE = 10;

function interactiveTerminal(inputStream, outputStream) {
  return Boolean(inputStream.isTTY && outputStream.isTTY && process.env.TERM !== "dumb");
}

// Color is opt-out via NO_COLOR and gated on a real TTY, so piped output and
// dumb terminals get clean ASCII instead of escape-code soup.
const COLOR = process.env.NO_COLOR ? false : Boolean(output.isTTY);

const sgr = (code) => (COLOR ? `\x1b[${code}m` : "");
const RESET = sgr(0);
const BOLD = sgr(1);
const DIM = sgr(2);
const CYAN = sgr(36);
const BRIGHT_CYAN = sgr(96);
const GREEN = sgr(32);
const BLUE = sgr(34);
const YELLOW = sgr(33);

const GLYPHS = COLOR
  ? { bar: "▌", on: "●", off: "○", arrow: "↑", darrow: "↓", enter: "⏎" }
  : { bar: "|", on: "*", off: " ", arrow: "^", darrow: "v", enter: "<-" };

const TAG_COLORS = {
  recommended: GREEN,
  current: BLUE,
  selected: BLUE,
  default: YELLOW
};

function paintTags(tags) {
  if (!tags.length) return "";
  const painted = tags.map((t) => `${TAG_COLORS[t] || DIM}${t}${RESET}`).join(`${DIM}, ${RESET}`);
  return `  ${painted}`;
}

function helpBar() {
  const key = (s) => `${DIM}${s}${RESET}`;
  return `${key(`${GLYPHS.arrow}${GLYPHS.darrow}`)} move  ${key(GLYPHS.enter)} select  ${key("q")} cancel`;
}

export function viewportStart(cursor, total, maxVisible) {
  if (total <= maxVisible) return 0;
  const half = Math.floor(maxVisible / 2);
  const start = cursor - half;
  if (start < 0) return 0;
  if (start + maxVisible > total) return total - maxVisible;
  return start;
}

function buildFrame({ title, items, cursor, getTags, maxVisible = MAX_VISIBLE }) {
  const lines = [`${BOLD}${title}${RESET}`, ""];
  const total = items.length;
  const start = viewportStart(cursor, total, maxVisible);
  const end = Math.min(start + maxVisible, total);
  // Overflow hints occupy a fixed line whether or not there is overflow, so the
  // frame height stays constant and incremental redraws never leave stale rows.
  lines.push(start > 0 ? `${DIM}   ${GLYPHS.arrow} ${start} more${RESET}` : "");
  for (let index = start; index < end; index++) {
    const item = items[index];
    const active = index === cursor;
    const tagText = paintTags(getTags ? getTags(item, index) : []);
    if (active) {
      const bar = `${BRIGHT_CYAN}${GLYPHS.bar}${RESET}`;
      const dot = `${BRIGHT_CYAN}${GLYPHS.on}${RESET}`;
      lines.push(`${bar} ${dot} ${CYAN}${BOLD}${item.label}${RESET}${tagText}`);
    } else {
      lines.push(`  ${DIM}${GLYPHS.off}${RESET} ${item.label}${tagText}`);
    }
  }
  lines.push(end < total ? `${DIM}   ${GLYPHS.darrow} ${total - end} more${RESET}` : "");
  lines.push("");
  lines.push(helpBar());
  return lines;
}

/**
 * Arrow-key list selector. TTY-only; callers gate on isTTY and supply their own
 * non-interactive path. Number keys jump to that 1-based row and Enter confirms,
 * so tests can drive it by feeding "3\n".
 */
async function select({
  title,
  items,
  initialIndex = 0,
  getTags,
  maxVisible = MAX_VISIBLE,
  input: inputStream = input,
  output: outputStream = output
} = {}) {
  if (!items.length) throw new Error("select requires at least one item");
  if (inputStream.destroyed || inputStream.readableEnded) return { cancelled: true };
  let cursor = Math.min(Math.max(initialIndex, 0), items.length - 1);
  let drawn = 0;

  const render = () => {
    if (drawn) outputStream.write(CURSOR_UP.repeat(drawn - 1) + "\r");
    const lines = buildFrame({ title, items, cursor, getTags, maxVisible });
    outputStream.write(lines.map((line) => CLEAR_LINE + line).join("\n"));
    drawn = lines.length;
  };

  const wasRaw = Boolean(inputStream.isRaw);
  const wasPaused = inputStream.isPaused();
  readline.emitKeypressEvents(inputStream);
  if (inputStream.isTTY && inputStream.setRawMode) inputStream.setRawMode(true);
  outputStream.write(HIDE_CURSOR);
  render();

  return await new Promise((resolve, reject) => {
    const finish = (cancelled, error) => {
      inputStream.removeListener("keypress", onKeypress);
      inputStream.removeListener("end", cancel);
      inputStream.removeListener("close", cancel);
      inputStream.removeListener("error", onError);
      if (!inputStream.destroyed && inputStream.isTTY && inputStream.setRawMode) inputStream.setRawMode(wasRaw);
      // Restore stdin to its prior flow state. emitKeypressEvents/resume left it
      // flowing; if it started paused (the usual CLI case), re-pausing lets the
      // event loop drain so the process exits after the final selection — while
      // still allowing a subsequent select() in the same run to resume cleanly.
      if (wasPaused) inputStream.pause();
      outputStream.write("\n" + SHOW_CURSOR);
      if (error) reject(error);
      else resolve({ index: cursor, item: items[cursor], cancelled });
    };
    const cancel = () => finish(true);
    const onError = error => finish(true, error);
    const onKeypress = (str, key) => {
      if (!key) return;
      if (key.name === "up" || key.name === "k") {
        cursor = (cursor - 1 + items.length) % items.length;
        render();
      } else if (key.name === "down" || key.name === "j") {
        cursor = (cursor + 1) % items.length;
        render();
      } else if (key.name === "return" || key.name === "enter") {
        finish(false);
      } else if (key.name === "q" || key.name === "escape" || (key.ctrl && ["c", "d"].includes(key.name))) {
        cancel();
      } else if (/^[1-9]$/.test(str || "")) {
        const target = Number(str) - 1;
        if (target < items.length) {
          cursor = target;
          render();
        }
      }
    };
    inputStream.on("keypress", onKeypress);
    inputStream.once("end", cancel);
    inputStream.once("close", cancel);
    inputStream.once("error", onError);
    inputStream.resume();
  });
}

function gptVersionScore(id) {
  const match = GPT_VERSION_RE.exec(id);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = match[2] === undefined ? 0 : Number(match[2]);
  return major * 1000 + minor;
}

export function rankModels(choices, target = "Codex") {
  if (target !== "Codex") return [...choices].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
  return [...choices]
    .map((choice, index) => ({ choice, index, score: gptVersionScore(choice.id) }))
    .sort((a, b) => {
      if (a.score !== undefined && b.score !== undefined && a.score !== b.score) return b.score - a.score;
      if (a.score !== undefined && b.score === undefined) return -1;
      if (a.score === undefined && b.score !== undefined) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.choice);
}

export function pickRecommended(choices, target = "Codex") {
  if (!choices.length) return { recommended: undefined, source: "first_available" };
  if (target === "Grok CLI") {
    const ranked = rankModels(choices, target).reverse();
    const recommended = ranked.find(choice => choice.id === "grok-4.7") || ranked[0];
    return { recommended: recommended.id, source: "first_available", ranked };
  }
  if (target !== "Codex") return { recommended: undefined, source: "first_available", ranked: rankModels(choices, target) };
  const ranked = rankModels(choices);
  const stable = ranked.filter((c) => STABLE_GPT_RE.test(c.id));
  if (stable.length) return { recommended: stable[0].id, source: "recommended_stable", ranked };
  return { recommended: ranked[0].id, source: "recommended_fallback", ranked };
}

export function orderForPrompt(ranked, recommended) {
  if (!recommended) return [...ranked];
  const found = ranked.find((c) => c.id === recommended);
  if (!found) return [...ranked];
  return [found, ...ranked.filter((c) => c.id !== recommended)];
}

export async function discoverModelsForRoute(route) {
  let response;
  try {
    response = await proxyModels(new Request("http://aerial.local/v1/models", { method: "GET", signal: AbortSignal.timeout(20000) }));
  } catch (error) {
    throw requestFailure("Could not load Copilot models", error?.aerialUpstreamStatus ?? (/Missing GitHub token/.test(error.message) ? 401 : undefined), error);
  }
  const payload = await readJsonSafely(response);
  if (!response.ok) {
    throw requestFailure("Could not load Copilot models", response.status, payload);
  }
  const models = Array.isArray(payload.data) ? payload.data : [];
  return modelsForRoute(models, route);
}

function currentModelFor(target) {
  try {
    const status = target === "Codex" ? codexStatus() : target === "Antigravity CLI" ? agyStatus() : target === "Grok CLI" ? grokStatus() : claudeStatus();
    return typeof status.model === "string" ? (status.upstreamModel || status.model) : undefined;
  } catch {
    return undefined;
  }
}

function currentEffortFor(target) {
  try {
    const status = target === "Codex" ? codexStatus() : target === "Antigravity CLI" ? agyStatus() : target === "Grok CLI" ? grokStatus() : claudeStatus();
    if (typeof status.effort !== "string") return undefined;
    return target === "Codex" ? normalizeCodexEffort(status.effort)
      : target === "Antigravity CLI" ? normalizeAgyEffort(status.effort) : normalizeEffort(status.effort);
  } catch {
    return undefined;
  }
}

export function normalizeEffortCandidates(values) {
  if (!Array.isArray(values)) return [];
  const normalized = new Set();
  for (const value of values) {
    const effort = normalizeEffort(value);
    if (effort) normalized.add(effort);
  }
  return EFFORT_VALUES.filter((effort) => normalized.has(effort));
}

export function normalizeCodexEffortCandidates(values) {
  if (!Array.isArray(values)) return [];
  const normalized = new Set();
  for (const value of values) {
    const effort = normalizeCodexEffort(value);
    if (effort) normalized.add(effort);
  }
  return CODEX_EFFORT_VALUES.filter((effort) => normalized.has(effort));
}

function isCatalogEffortTarget(target) {
  return target === "Antigravity CLI" || target === "Grok CLI";
}

export function assertValidSetupEffort(target, raw) {
  if (target === "Codex") return assertValidCodexEffort(raw);
  if (isCatalogEffortTarget(target)) return assertValidCatalogEffort(raw, target);
  return assertValidEffort(raw);
}

function effortUsage(target, candidates, restricted) {
  if (!restricted) return target === "Codex" ? CODEX_EFFORT_USAGE : isCatalogEffortTarget(target) ? AGY_EFFORT_USAGE : CLAUDE_EFFORT_USAGE;
  return `<${candidates.join("|")}>`;
}

function defaultEffortFor(candidates) {
  return candidates.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : candidates[0];
}

export async function chooseSetupModel({
  target,
  route,
  explicitModel,
  availableModels,
  prompt,
  input: inputStream = input,
  output: outputStream = output
} = {}) {
  if (explicitModel) return { model: explicitModel, choices: availableModels ?? [], source: "explicit" };
  const discovered = availableModels ?? await discoverModelsForRoute(route);
  const raw = target === "Grok CLI" ? discovered.filter(model => isGrokModel(model.id)) : discovered;
  if (!raw.length) {
    throw new Error(`No Copilot models currently advertise the ${route} route needed by ${target}. Run \`aerial probe\` to inspect the full model list.`);
  }
  const { recommended, source: recommendedSource, ranked } = pickRecommended(raw, target);
  const choices = ranked;
  const promptListed = orderForPrompt(ranked, recommended);
  const shouldPrompt = prompt ?? interactiveTerminal(inputStream, outputStream);
  if (!shouldPrompt) return { model: recommended || choices[0].id, choices, source: recommendedSource, recommended };

  const current = currentModelFor(target);
  const items = promptListed.map((choice) => ({ label: choice.id, id: choice.id }));
  const currentIndex = items.findIndex((item) => item.id === current);
  const initialIndex = currentIndex >= 0 ? currentIndex : 0;

  outputStream.write(`Available ${target} models (${route} route):\n`);
  if (!recommended) outputStream.write("  Listed by model name; no quality recommendation is implied.\n");
  if (recommendedSource === "recommended_fallback") {
    outputStream.write(`  No stable gpt-N.M model available; ${recommended} is the fallback. Pass --model <id> to override.\n`);
  }

  const { item, cancelled } = await select({
    title: `Choose ${target} model:`,
    items,
    initialIndex,
    getTags: (it) => {
      const tags = [];
      if (it.id === recommended) tags.push("recommended");
      if (it.id === current) tags.push("current");
      return tags;
    },
    input: inputStream,
    output: outputStream
  });
  if (cancelled) throw new Error(`${target} setup cancelled.`);
  return { model: item.id, choices, source: "prompt", displayed: true, recommended };
}

export function formatModelChoices({ target, route, choices, selectedModel, source, recommended }) {
  if (!choices.length) return [];
  const lines = [
    `Available ${target} models (${route} route):`
  ];
  for (const [index, choice] of choices.slice(0, MAX_LISTED_MODELS).entries()) {
    const markers = [];
    if (choice.id === recommended) markers.push("recommended");
    if (choice.id === selectedModel) markers.push("selected");
    const suffix = markers.length ? `  (${markers.join(", ")})` : "";
    lines.push(`  ${index + 1}. ${choice.id}${suffix}`);
  }
  if (choices.length > MAX_LISTED_MODELS) lines.push(`  ... ${choices.length - MAX_LISTED_MODELS} more`);
  if (source === "first_available" || source === "recommended_stable") {
    lines.push(`No interactive terminal detected; selected ${selectedModel}. Pass --model <id> to choose a different model.`);
  } else if (source === "recommended_fallback") {
    lines.push(`No stable gpt-N.M model available; selected ${selectedModel}. Pass --model <id> to override.`);
  } else {
    lines.push(`Selected ${target} model: ${selectedModel}`);
  }
  return lines;
}

export async function chooseSetupEffort({
  target,
  explicitEffort,
  model,
  supportedEfforts,
  prompt,
  input: inputStream = input,
  output: outputStream = output
} = {}) {
  const isCodex = target === "Codex";
  const usesCatalogEfforts = isCatalogEffortTarget(target);
  const catalogEfforts = Array.isArray(supportedEfforts) ? supportedEfforts.map(normalizeAgyEffort) : [];
  const restrictedEfforts = isCodex
    ? normalizeCodexEffortCandidates(supportedEfforts)
    : usesCatalogEfforts ? AGY_EFFORT_VALUES.filter(value => catalogEfforts.includes(value))
    : claudeSetupEfforts(model, supportedEfforts);
  const restricted = restrictedEfforts.length > 0;
  const globalEfforts = isCodex ? CODEX_EFFORT_VALUES : usesCatalogEfforts && supportedEfforts === undefined ? AGY_EFFORT_VALUES : [];
  const candidates = restricted ? restrictedEfforts : globalEfforts;
  if (target === "Antigravity CLI" && !candidates.length) throw new Error(`No compatible Antigravity CLI reasoning effort is advertised for ${model || "this model"}.`);
  if (explicitEffort !== undefined) {
    const requested = assertValidSetupEffort(target, explicitEffort);
    if (usesCatalogEfforts) {
      if (!candidates.length) throw new Error(`${model || "This model"} advertises no compatible reasoning effort. Omit --effort to use the ${target} default.`);
      if (!candidates.includes(requested)) throw new Error(`${model || "This model"} does not support --effort ${requested}. Choose: ${candidates.join(", ")}.`);
      return { effort: requested, source: "explicit", displayed: false, supportedEfforts: restricted ? candidates : undefined };
    }
    if (isCodex) {
      const resolved = resolveCodexEffort(requested, supportedEfforts);
      return {
        effort: resolved.resolvedEffort,
        requestedEffort: requested,
        reason: resolved.reason,
        source: "explicit",
        displayed: false,
        supportedEfforts: restricted ? candidates : undefined
      };
    }
    const resolved = resolveClaudeSetupEffort(requested, model, supportedEfforts);
    return {
      effort: resolved.resolvedEffort,
      requestedEffort: requested,
      reason: resolved.reason,
      source: "explicit",
      displayed: false,
      supportedEfforts: restricted ? candidates : undefined
    };
  }
  if (!candidates.length) return { effort: undefined, source: "model_default", reason: "no_verified_persistent_effort", displayed: false };
  const shouldPrompt = prompt ?? interactiveTerminal(inputStream, outputStream);
  const current = shouldPrompt || usesCatalogEfforts ? currentEffortFor(target) : undefined;
  if (!shouldPrompt) {
    const effort = usesCatalogEfforts && candidates.includes(current) ? current : defaultEffortFor(candidates);
    return { effort, source: "default_non_tty", displayed: false, supportedEfforts: restricted ? candidates : undefined };
  }
  const currentIndex = candidates.indexOf(current);
  const defaultIndex = candidates.indexOf(DEFAULT_EFFORT);
  const initialIndex = currentIndex >= 0 ? currentIndex : defaultIndex >= 0 ? defaultIndex : 0;
  const { item, cancelled } = await select({
    title: `Choose ${target} reasoning effort:`,
    items: candidates.map((value) => ({ label: value, value })),
    initialIndex,
    getTags: (it) => {
      const tags = [];
      if (it.value === DEFAULT_EFFORT) tags.push("default");
      if (it.value === current) tags.push("current");
      return tags;
    },
    input: inputStream,
    output: outputStream
  });
  if (cancelled) throw new Error(`${target} setup cancelled.`);
  const effort = isCodex
    ? resolveCodexEffort(item.value, supportedEfforts).resolvedEffort
    : usesCatalogEfforts ? item.value
    : resolveClaudeSetupEffort(item.value, model, supportedEfforts).resolvedEffort;
  return { effort, source: "prompt", displayed: true, supportedEfforts: restricted ? candidates : undefined };
}

export function formatEffortSelection({ target, effort, requestedEffort, reason, source, supportedEfforts }) {
  if (source === "model_default") return `${target} effort: client default (no verified persistent effort support for this model).`;
  if (requestedEffort && requestedEffort !== effort) {
    const reasons = {
      max_is_session_only: "max cannot be saved in Claude settings; use claude --effort max for a single session",
      ultracode_is_workflow_mode: "ultracode is a Claude workflow mode; setup saves an API effort level",
      client_and_model_capabilities: "limited by Claude Code and the selected model"
    };
    return `Selected ${target} effort: ${requestedEffort} -> ${effort} (${reasons[reason] || "limited by the selected model"}).`;
  }
  if (source === "explicit") return `Selected ${target} effort: ${effort}`;
  if (source === "prompt") return `Selected ${target} effort: ${effort}`;
  const restrictedEfforts = target === "Codex"
    ? normalizeCodexEffortCandidates(supportedEfforts)
    : normalizeEffortCandidates(supportedEfforts);
  const restricted = restrictedEfforts.length > 0;
  return `No interactive terminal detected; selected ${target} effort: ${effort}. Pass --effort ${effortUsage(target, restrictedEfforts, restricted)} to choose a different effort.`;
}
