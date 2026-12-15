import fs from "node:fs";
import path from "node:path";
import { agySettingsFile, writePrivateFile } from "../shared/paths.js";
import { ensureApiKey, loadConfig, readStoredApiKey } from "../shared/config.js";
import { AGY_EFFORT_VALUES, assertValidAgyEffort } from "../shared/effort.js";
import { localBaseUrl } from "../shared/urls.js";
import { backupIfExists, backupPathsFor } from "./backups.js";
import { dependsOnAerial, takeoverPath, writeClientTakeover } from "./takeover.js";
import { readAgyUserEnvironment, requireAgySetupPlatform, writeAgyUserEnvironment } from "./agy-environment.js";
import { readAgyPresets } from "./agy-presets.js";

const SCHEMA = "aerial.agy-environment.v1";
const ENV_NAMES = ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const environmentPath = file => `${file}.aerial-env.json`;
const readFile = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;

function parseSettings(text) {
  let doc;
  try { doc = text === null ? {} : JSON.parse(text); } catch { throw new Error("agy configuration must contain valid JSON. Client configuration was not changed."); }
  if (!object(doc)) throw new Error("agy configuration must be an object. Client configuration was not changed.");
  for (const value of [doc.customModelsConfig, doc.customModelsConfig?.customModels, doc.customModelsConfig?.customModels?.aerial]) {
    if (value !== undefined && !object(value)) throw new Error("agy custom model configuration must contain objects. Client configuration was not changed.");
  }
  for (const entry of Object.values(doc.customModelsConfig?.customModels || {})) {
    if (!object(entry) || entry.modelFeatures !== undefined && !object(entry.modelFeatures)) {
      throw new Error("agy custom model entries and modelFeatures must be objects. Client configuration was not changed.");
    }
  }
  return doc;
}

function validEnvironment(value) {
  return object(value) && Object.keys(value).length === ENV_NAMES.length
    && ENV_NAMES.every(name => value[name] === null || typeof value[name] === "string" && !value[name].includes("\0"));
}

function readEnvironmentState(file, journalFile = environmentPath(file)) {
  const text = readFile(journalFile);
  if (text === null) return { text, state: undefined };
  let state;
  try { state = JSON.parse(text); } catch { /* Report no journal contents. */ }
  if (!object(state) || state.schema !== SCHEMA || state.file !== path.resolve(file)
    || !validEnvironment(state.original) || !validEnvironment(state.applied)
    || state.presetLabels !== undefined && (!object(state.presetLabels) || !Object.values(state.presetLabels).every(preset =>
      object(preset) && typeof preset.model === "string" && /^gemini-[a-z0-9][a-z0-9._-]*$/.test(preset.model) && AGY_EFFORT_VALUES.includes(preset.effort)))
    || typeof state.active !== "boolean" || !(state.pending === null || validEnvironment(state.pending))
    || !object(state.backups) || !Object.values(state.backups).every(validEnvironment)
    || !object(state.managedBackups) || Object.keys(state.managedBackups).length !== Object.keys(state.backups).length
    || !Object.keys(state.backups).every(backup => typeof state.managedBackups[backup] === "boolean")) {
    throw new Error("Invalid agy environment recovery journal. Preserve the journal and recover it before changing agy setup.");
  }
  return { text, state };
}

function archivedEnvironmentState(file, backupPath) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) return undefined;
  const prefix = `${path.basename(environmentPath(file))}.detached-`;
  const archives = fs.readdirSync(dir).filter(name => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
    .sort((left, right) => Number(right.slice(prefix.length)) - Number(left.slice(prefix.length)));
  for (const name of archives) {
    const journal = readEnvironmentState(file, path.join(dir, name));
    if (journal.state && Object.hasOwn(journal.state.backups, backupPath)) {
      // The archive remains immutable. On transaction failure there was no
      // active journal to restore, so remove only the newly created one.
      return { text: null, state: journal.state };
    }
  }
  return undefined;
}

function writeEnvironmentState(file, state) {
  writePrivateFile(environmentPath(file), `${JSON.stringify(state, null, 2)}\n`);
}

function restoreFile(file, content) {
  if (content !== null) writePrivateFile(file, content);
  else if (fs.existsSync(file)) fs.unlinkSync(file);
}

function attempt(action) {
  try { action(); return true; } catch { return false; }
}

export function setupAgy({ model, effort = "medium", presets, environmentOptions } = {}) {
  requireAgySetupPlatform(environmentOptions?.platform);
  const selectedEffort = assertValidAgyEffort(effort);
  presets ??= readAgyPresets();
  const clientModel = presets.find(preset => preset.model === model && preset.effort === selectedEffort)?.label;
  if (!clientModel) throw new Error("No matching native agy preset. Choose a listed model and effort, or use manual --settings and --model configuration.");
  const file = agySettingsFile();
  const original = readFile(file);
  const current = parseSettings(original);
  const next = `${JSON.stringify({ ...current, modelProvider: "gemini", model: clientModel }, null, 2)}\n`;
  const previousJournal = readEnvironmentState(file);
  const previousEnvironment = readAgyUserEnvironment(environmentOptions);
  const previousTakeover = readFile(takeoverPath(file));
  const { apiKey, config } = ensureApiKey();
  const desired = { GEMINI_API_KEY: apiKey, GOOGLE_GEMINI_BASE_URL: localBaseUrl(config) };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const backup = backupIfExists(file);
  // The built-in preset may predate Aerial. Track ownership explicitly rather
  // than guessing from a model/provider pair shared with ordinary Google use.
  const retainBaseline = previousJournal.state && (previousJournal.state.pending !== null || previousJournal.state.active);
  const state = retainBaseline ? previousJournal.state : {
    schema: SCHEMA, file: path.resolve(file), original: previousEnvironment,
    applied: previousEnvironment, pending: null, active: false,
    backups: previousJournal.state?.backups || {}, managedBackups: previousJournal.state?.managedBackups || {}
  };
  const pending = { ...state, pending: desired,
    backups: { ...state.backups, ...(backup ? { [backup]: previousEnvironment } : {}) },
    managedBackups: { ...state.managedBackups, ...(backup ? { [backup]: Boolean(previousJournal.state?.active) } : {}) } };
  let journalWritten = false, environmentAttempted = false, configAttempted = false;
  try {
    writeEnvironmentState(file, pending);
    journalWritten = true;
    environmentAttempted = true;
    writeAgyUserEnvironment(desired, environmentOptions);
    configAttempted = true;
    const resetBaseline = previousJournal.state?.active === false && previousJournal.state.pending === null;
    const takeover = writeClientTakeover({ target: "agy", file, original, next, backups: backupPathsFor(file), resetBaseline });
    const presetLabels = { ...previousJournal.state?.presetLabels, ...Object.fromEntries(presets.map(({ label, model, effort }) => [label, { model, effort }])) };
    writeEnvironmentState(file, { ...pending, applied: desired, pending: null, active: true, presetLabels });
    return { file, backup, ...takeover, model, clientModel, effort: selectedEffort, restartRequired: true };
  } catch {
    let restored = true;
    if (configAttempted) {
      const configRestored = attempt(() => restoreFile(file, original));
      const takeoverRestored = attempt(() => restoreFile(takeoverPath(file), previousTakeover));
      restored = configRestored && takeoverRestored;
    }
    if (environmentAttempted) restored = attempt(() => writeAgyUserEnvironment(previousEnvironment, environmentOptions)) && restored;
    if (journalWritten && restored) restored = attempt(() => restoreFile(environmentPath(file), previousJournal.text));
    // This backup belongs only to the failed setup. Without its rolled-back
    // environment snapshot, keeping it as "latest" would break paired restore.
    if (restored && backup) restored = attempt(() => fs.unlinkSync(backup));
    throw new Error(restored ? "agy setup failed; client configuration and user environment were restored."
      : "agy setup failed and automatic rollback was incomplete. Preserve the recovery journals before retrying.");
  }
}

function changeEnvironment(file, journal, current, desired, environmentOptions, archive, active = journal.state.active) {
  let journalWritten = false, environmentAttempted = false;
  try {
    writeEnvironmentState(file, { ...journal.state, pending: desired });
    journalWritten = true;
    environmentAttempted = true;
    writeAgyUserEnvironment(desired, environmentOptions);
    if (archive) {
      let stamp = Date.now();
      let destination;
      do { destination = `${environmentPath(file)}.detached-${stamp++}`; } while (fs.existsSync(destination));
      fs.renameSync(environmentPath(file), destination);
    } else writeEnvironmentState(file, { ...journal.state, applied: desired, pending: null, active });
  } catch {
    let restored = !environmentAttempted || attempt(() => writeAgyUserEnvironment(current, environmentOptions));
    if (journalWritten && restored) restored = attempt(() => restoreFile(environmentPath(file), journal.text));
    throw new Error(restored ? "Could not change the agy user environment; its previous state was restored."
      : "Could not change the agy user environment and automatic rollback was incomplete. Preserve its recovery journal.");
  }
}

export function restoreAgyEnvironment(file, backupPath, environmentOptions) {
  let journal = readEnvironmentState(file);
  if (!journal.state) journal = archivedEnvironmentState(file, backupPath) || journal;
  if (!journal.state) {
    if (fs.existsSync(takeoverPath(file)) || dependsOnAerial("agy", parseSettings(readFile(file)))) {
      throw new Error("The selected Aerial agy backup has no matching environment recovery journal. Restore its configuration and user environment together.");
    }
    return { restored: false, reason: "not_managed" };
  }
  if (!Object.hasOwn(journal.state.backups, backupPath)) throw new Error("The selected agy backup has no environment snapshot. Client configuration and user environment must be recovered together.");
  const current = readAgyUserEnvironment(environmentOptions);
  changeEnvironment(file, journal, current, journal.state.backups[backupPath], environmentOptions, false, journal.state.managedBackups[backupPath]);
  return { restored: true };
}

export function detachAgyEnvironment(file, environmentOptions) {
  const journal = readEnvironmentState(file);
  if (!journal.state) {
    if (fs.existsSync(takeoverPath(file)) || dependsOnAerial("agy", parseSettings(readFile(file)))) {
      throw new Error("agy still references Aerial but has no environment recovery journal. Restore its user environment manually before removing the Aerial configuration.");
    }
    return { detached: false, reason: "not_managed" };
  }
  const current = readAgyUserEnvironment(environmentOptions);
  const desired = { ...current };
  for (const name of ENV_NAMES) {
    if (current[name] === journal.state.applied[name] || journal.state.pending && current[name] === journal.state.pending[name]) {
      desired[name] = journal.state.original[name];
    }
  }
  changeEnvironment(file, journal, current, desired, environmentOptions, true);
  return { detached: true };
}

export function agyStatus({ env = process.env, environmentOptions } = {}) {
  const file = agySettingsFile();
  const result = { target: "agy", file, backups: backupPathsFor(file) };
  let doc;
  let text;
  try {
    text = readFile(file);
    doc = parseSettings(text);
  } catch { return { ...result, state: "invalid", error: "agy configuration is not valid JSON or has invalid custom model settings." }; }
  const legacyEffort = doc.modelProvider === "gemini" && /^Gemini 4 Neon \((Low|Medium|High|XHigh)\)$/.exec(doc.model)?.[1].toLowerCase();
  if (legacyEffort) result.effort = legacyEffort;
  const hasTakeover = fs.existsSync(takeoverPath(file));
  const hasEnvironment = fs.existsSync(environmentPath(file));
  const legacy = dependsOnAerial("agy", doc);
  if (!hasTakeover && !hasEnvironment && !legacy) return { ...result, state: text === null ? "missing" : "not-aerial" };
  let model = legacyEffort ? "gemini-4-neon" : undefined;
  try {
    const journal = readEnvironmentState(file);
    const labels = journal.state?.presetLabels;
    if (doc.modelProvider === "gemini" && labels && Object.hasOwn(labels, doc.model)) {
      model = labels[doc.model].model;
      result.effort = labels[doc.model].effort;
    }
    const configured = Boolean(result.effort);
    if (journal.state?.active === false && journal.state.pending === null) return { ...result, state: text === null ? "missing" : "not-aerial" };
    if (!journal.state) return { ...result, state: "aerial-drift", model, clientModel: doc.model,
      warning: "agy has no environment recovery journal; its original user environment cannot be restored automatically.",
      conflicts: [{ source: "recovery", key: "agy environment journal" }],
      migration: "recover the agy environment journal before changing setup" };
    const config = loadConfig();
    const expectedUrl = localBaseUrl(config);
    const key = readStoredApiKey();
    const persisted = readAgyUserEnvironment(environmentOptions);
    const keyMatches = Boolean(key) && persisted.GEMINI_API_KEY === key;
    const urlMatches = persisted.GOOGLE_GEMINI_BASE_URL === expectedUrl;
    const conflicts = [!keyMatches && "GEMINI_API_KEY", !urlMatches && "GOOGLE_GEMINI_BASE_URL"]
      .filter(Boolean).map(key => ({ source: "user environment", key }));
    const state = !configured || !keyMatches || journal.state.pending !== null ? "aerial-drift" : !urlMatches ? "aerial-stale" : "aerial";
    return { ...result, state, model, clientModel: doc.model,
      ...(urlMatches ? { baseUrl: expectedUrl } : {}),
      restartRequired: env.GEMINI_API_KEY !== persisted.GEMINI_API_KEY || env.GOOGLE_GEMINI_BASE_URL !== persisted.GOOGLE_GEMINI_BASE_URL,
      ...(conflicts.length ? { conflicts } : {}),
      ...(state !== "aerial" ? { migration: "run aerial setup agy" } : {}) };
  } catch {
    return { ...result, state: "aerial-drift", model, clientModel: doc.model,
      error: "Could not verify the agy user environment or recovery journal.", migration: "check the recovery journal and rerun aerial setup agy on Windows" };
  }
}
