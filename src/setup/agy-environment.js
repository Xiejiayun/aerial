import { spawnSync } from "node:child_process";

const NAMES = ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"];
const SCRIPT_HEADER = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
`;

const READ_SCRIPT = `${SCRIPT_HEADER}
try {
  $values = [ordered]@{}
  foreach ($name in @('GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL')) {
    $values[$name] = [Environment]::GetEnvironmentVariable($name, 'User')
  }
  [Console]::Out.Write(($values | ConvertTo-Json -Compress))
} catch {
  exit 1
}
`;

const WRITE_SCRIPT = `${SCRIPT_HEADER}
try {
  $values = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $names = @('GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL')
  $previous = @{}
  foreach ($name in $names) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'User')
  }
  $written = @()
  try {
    foreach ($name in $names) {
      [Environment]::SetEnvironmentVariable($name, $values.$name, 'User')
      $written += $name
    }
  } catch {
    $rollbackFailed = $false
    foreach ($name in $written) {
      try {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'User')
      } catch {
        $rollbackFailed = $true
      }
    }
    if ($rollbackFailed) { exit 2 }
    exit 1
  }
} catch {
  exit 1
}
`;

export function requireAgySetupPlatform(platform = process.platform) {
  if (platform !== "win32") throw new Error("Automatic agy user environment setup is supported only on Windows. Configure GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL manually on this platform.");
}

function normalizedValues(values) {
  if (!values || typeof values !== "object" || Array.isArray(values) || Object.keys(values).length !== NAMES.length) {
    throw new Error("Expected GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL as strings or null.");
  }
  const result = {};
  for (const name of NAMES) {
    if (!Object.hasOwn(values, name)) throw new Error("Expected GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL as strings or null.");
    const value = values[name];
    if (value !== null && (typeof value !== "string" || value.includes("\0"))) {
      throw new Error("Expected GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL as strings or null without null characters.");
    }
    // Windows treats an empty user environment value as deletion.
    result[name] = value === "" ? null : value;
  }
  return result;
}

function invoke(script, input, run, action) {
  const message = `Could not ${action} the Windows user environment for agy.`;
  let result;
  try {
    result = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 1024 * 1024
    });
  } catch {
    throw new Error(message);
  }
  if (result?.error || result?.signal || result?.status !== 0) {
    if (action === "update" && result?.status === 2) throw new Error(`${message} Automatic rollback also failed.`);
    throw new Error(message);
  }
  return result.stdout;
}

export function readAgyUserEnvironment({ run = spawnSync, platform = process.platform } = {}) {
  requireAgySetupPlatform(platform);
  const stdout = invoke(READ_SCRIPT, undefined, run, "read");
  try {
    return normalizedValues(JSON.parse(stdout));
  } catch {
    throw new Error("Could not read the Windows user environment for agy: invalid response.");
  }
}

export function writeAgyUserEnvironment(values, { run = spawnSync, platform = process.platform } = {}) {
  requireAgySetupPlatform(platform);
  invoke(WRITE_SCRIPT, JSON.stringify(normalizedValues(values)), run, "update");
}
