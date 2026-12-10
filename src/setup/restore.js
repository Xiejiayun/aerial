import fs from "node:fs";
import { backupPathsFor, findLatestBackup } from "./backups.js";
import { logEvent } from "../shared/log.js";
import { atomicWriteFile } from "../shared/utils.js";
import { writePrivateFile } from "../shared/paths.js";
import { CLIENTS, validateClientContent } from "./clients.js";
import { detachClientTakeover, takeoverPath, dependsOnAerial, recordRestoredClientTakeover } from "./takeover.js";
import { restoreAgyEnvironment, detachAgyEnvironment } from "./agy.js";

const PRE_RESTORE_PREFIX = ".aerial-pre-restore-";

function clientDescriptor(target) {
  const descriptor = CLIENTS[target];
  if (!descriptor) throw new Error(`Unknown restore target: ${target}. Use codex, claude, agy, grok, or all.`);
  return descriptor;
}

function clientFile(target) {
  return clientDescriptor(target).file();
}

function resolveWritePath(file) {
  if (!fs.existsSync(file)) return file;
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

function resolveRestoreMode(writePath, backupPath, targetExisted) {
  if (process.platform === "win32") return undefined;
  let preserved;
  if (targetExisted) {
    try { preserved = fs.statSync(writePath).mode & 0o777; } catch { preserved = undefined; }
  }
  if (preserved === undefined) {
    try { preserved = fs.statSync(backupPath).mode & 0o777; } catch { preserved = 0o600; }
  }
  return preserved & 0o600;
}

export function restoreClient(target, { now = () => new Date(), environmentOptions } = {}) {
  const file = clientFile(target);
  const writePath = resolveWritePath(file);
  const latest = findLatestBackup(file);
  if (!latest) {
    return { target, ok: true, restored: false, reason: "no_backup", file };
  }
  let backupContent;
  try {
    backupContent = fs.readFileSync(latest.path);
  } catch (err) {
    throw new Error(`Restore failed: cannot read backup ${latest.path}: ${err.message}`);
  }
  validateClientContent(clientDescriptor(target), backupContent, "Restore aborted: backup");
  const targetExisted = fs.existsSync(writePath);
  const journalRestore = target === "agy" || target === "grok";
  const previous = journalRestore && targetExisted ? fs.readFileSync(writePath) : null;
  const previousTakeover = journalRestore && fs.existsSync(takeoverPath(file)) ? fs.readFileSync(takeoverPath(file)) : null;
  const mode = resolveRestoreMode(writePath, latest.path, targetExisted);
  let snapshot;
  const writeOpts = mode !== undefined ? { mode } : undefined;
  let written = false;
  try {
    if (targetExisted) {
      const stamp = now().toISOString().replace(/[:.]/g, "-");
      snapshot = `${writePath}${PRE_RESTORE_PREFIX}${stamp}`;
      writePrivateFile(snapshot, fs.readFileSync(writePath));
    }
    atomicWriteFile(writePath, backupContent, writeOpts);
    written = true;
    if (journalRestore) {
      // Restoring an earlier effort must keep the original teardown baseline
      // while recording the restored preset as managed. Finish journal writes
      // before the environment transaction so later failure can roll back both.
      recordRestoredClientTakeover({ target, file, content: backupContent.toString("utf8") });
      if (target === "agy") restoreAgyEnvironment(file, latest.path, environmentOptions);
    }
  } catch (err) {
    if (journalRestore && written) {
      if (previous !== null) writePrivateFile(writePath, previous);
      else fs.unlinkSync(writePath);
      if (previousTakeover !== null) writePrivateFile(takeoverPath(file), previousTakeover);
      else if (fs.existsSync(takeoverPath(file))) fs.unlinkSync(takeoverPath(file));
    }
    if (err.code === "EXDEV") {
      throw new Error(`Restore failed: backup and target on different filesystems (EXDEV). File: ${writePath}. Move the backup next to the target and retry.`);
    }
    throw err;
  }
  logEvent("setup_restore", { target, file: writePath, from: latest.path, snapshot, mode });
  return { target, ok: true, restored: true, file: writePath, from: latest.path, snapshot, mode };
}

export function restoreAllClients(opts) {
  const results = {};
  for (const target of Object.keys(CLIENTS)) {
    try {
      results[target] = restoreClient(target, opts);
    } catch (err) {
      results[target] = { target, ok: false, error: err.message };
    }
  }
  const ok = Object.values(results).every((r) => r.ok);
  return { ok, results };
}

export function detachAllClients({ environmentOptions } = {}) {
  const results = {};
  for (const target of Object.keys(CLIENTS)) {
    try {
      const file = clientFile(target);
      if (target === "agy") {
        const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
        const stateFile = takeoverPath(file);
        const previousState = fs.existsSync(stateFile) ? fs.readFileSync(stateFile) : null;
        if (previous !== null && !fs.existsSync(`${file}.aerial-env.json`)) {
          let doc;
          try { doc = JSON.parse(previous.toString("utf8")); } catch { throw new Error("agy configuration is invalid. Repair it before teardown."); }
          if (previousState !== null || doc && typeof doc === "object" && dependsOnAerial(target, doc)) {
            throw new Error("agy still references Aerial but its user environment recovery journal is missing. Restore the original Gemini user environment and remove the Aerial agy settings before teardown.");
          }
        }
        try {
          const result = detachClientTakeover({ target, file, backups: backupPathsFor(file) });
          const environment = detachAgyEnvironment(file, environmentOptions);
          results[target] = { ...result, environment };
        } catch (error) {
          if (previous !== null) writePrivateFile(file, previous);
          if (previousState !== null) writePrivateFile(stateFile, previousState);
          throw error;
        }
      } else {
        results[target] = detachClientTakeover({ target, file, backups: backupPathsFor(file) });
      }
    } catch (error) { results[target] = { target, ok: false, error: error.message }; }
  }
  return { ok: Object.values(results).every(result => result.ok), results };
}
