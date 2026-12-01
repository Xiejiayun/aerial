import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readAgyUserEnvironment, writeAgyUserEnvironment } from "../src/setup/agy-environment.js";

const prior = { GEMINI_API_KEY: "previous-fixture-key", GOOGLE_GEMINI_BASE_URL: "https://previous.invalid" };
const next = { GEMINI_API_KEY: 'fixture-secret-汉字-"-\n-$(exit 4)', GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:18181" };
const success = { status: 0, stdout: "", stderr: "" };

test("agy reads only the two user environment values through captured PowerShell output", () => {
  const result = readAgyUserEnvironment({ platform: "win32", run(file, args, options) {
    assert.equal(file, "powershell.exe");
    assert.deepEqual(args.slice(0, -1), ["-NoProfile", "-NonInteractive", "-Command"]);
    assert.match(args.at(-1), /GetEnvironmentVariable\(\$name, 'User'\)/);
    assert.equal(options.encoding, "utf8");
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
    return { ...success, stdout: JSON.stringify(prior) };
  } });
  assert.deepEqual(result, prior);
});

test("agy environment writes carry secrets only in stdin and normalize empty strings to deletion", () => {
  let captured;
  const run = (file, args, options) => {
    captured = { file, args, options };
    assert.ok(!JSON.stringify(args).includes("fixture-secret"));
    assert.equal(options.env, undefined);
    assert.deepEqual(JSON.parse(options.input), next);
    assert.match(args.at(-1), /\[Console\]::In\.ReadToEnd\(\) \| ConvertFrom-Json/);
    assert.match(args.at(-1), /SetEnvironmentVariable\(\$name, \$values\.\$name, 'User'\)/);
    return success;
  };
  assert.equal(writeAgyUserEnvironment(next, { platform: "win32", run }), undefined);
  assert.equal(captured.file, "powershell.exe");
  assert.equal(captured.options.windowsHide, true);
  writeAgyUserEnvironment({ GEMINI_API_KEY: "", GOOGLE_GEMINI_BASE_URL: null }, {
    platform: "win32", run(file, args, options) {
      assert.deepEqual(JSON.parse(options.input), { GEMINI_API_KEY: null, GOOGLE_GEMINI_BASE_URL: null });
      return success;
    }
  });
  assert.deepEqual(readAgyUserEnvironment({ platform: "win32", run: () => ({ ...success, stdout: '{"GEMINI_API_KEY":"","GOOGLE_GEMINI_BASE_URL":null}' }) }), {
    GEMINI_API_KEY: null, GOOGLE_GEMINI_BASE_URL: null
  });
});

test("agy rejects incomplete or incorrectly typed environment values before invoking PowerShell", () => {
  for (const values of [null, [], {}, { GEMINI_API_KEY: "only-one" }, { ...next, unrelated: "extra" },
    { ...next, GEMINI_API_KEY: 42 }, { ...next, GOOGLE_GEMINI_BASE_URL: false }, { ...next, GEMINI_API_KEY: "a\0b" }]) {
    assert.throws(() => writeAgyUserEnvironment(values, { platform: "win32", run() { assert.fail("must not execute"); } }), /Expected GEMINI_API_KEY/);
  }
});

test("agy rejects malformed read output without exposing it in errors", () => {
  for (const stdout of ["fixture-secret", "null", "[]", "{}", '{"GEMINI_API_KEY":"fixture-secret","GOOGLE_GEMINI_BASE_URL":42}', JSON.stringify({ ...prior, extra: "fixture-secret" })]) {
    assert.throws(() => readAgyUserEnvironment({ platform: "win32", run: () => ({ ...success, stdout }) }), (error) => {
      assert.match(error.message, /invalid response/);
      assert.ok(!error.message.includes("fixture-secret"));
      return true;
    });
  }
});

test("agy reports command, exit and rollback failures without exposing child-process details", () => {
  const runners = [
    () => { throw new Error("fixture-secret thrown"); },
    () => ({ status: 1, stderr: "fixture-secret stderr", stdout: "fixture-secret stdout" }),
    () => ({ status: null, error: new Error("fixture-secret spawn failure") }),
    () => ({ status: 0, signal: "SIGTERM", stdout: "fixture-secret stdout" }),
    () => undefined
  ];
  for (const run of runners) {
    for (const operation of [() => readAgyUserEnvironment({ platform: "win32", run }), () => writeAgyUserEnvironment(next, { platform: "win32", run })]) {
      assert.throws(operation, (error) => !error.message.includes("fixture-secret") && /Could not/.test(error.message));
    }
  }
  assert.throws(() => writeAgyUserEnvironment(next, { platform: "win32", run: () => ({ status: 2, stderr: "fixture-secret" }) }), /Automatic rollback also failed/);
});

test("agy automatic persistent environment changes are explicitly Windows-only", () => {
  for (const platform of ["linux", "darwin"]) {
    const options = { platform, run() { assert.fail("unsupported platform must not execute"); } };
    assert.throws(() => readAgyUserEnvironment(options), /supported only on Windows/);
    assert.throws(() => writeAgyUserEnvironment(next, options), /supported only on Windows/);
  }
});

// Execute the production control flow against an in-memory PowerShell type.
// The injected runner removes every Environment API access before execution;
// neither the real user environment nor the registry is touched by these tests.
function inMemoryRunner({ failWrites = [] } = {}) {
  let result;
  return {
    run(file, args, options) {
      const source = args.at(-1);
      assert.match(source, /\[Environment\]::/);
      const isolated = source.replaceAll("[Environment]::", "[AgyEnvironmentFixture]::");
      assert.doesNotMatch(isolated, /\[(?:System\.)?Environment\]/i);
      const script = `
class AgyEnvironmentFixture {
  static [hashtable] $Values = @{ GEMINI_API_KEY = 'previous-fixture-key'; GOOGLE_GEMINI_BASE_URL = 'https://previous.invalid' }
  static [int] $Writes = 0
  static [string] GetEnvironmentVariable([string]$name, [string]$target) {
    if ($target -ne 'User') { throw 'Unexpected environment scope' }
    return [AgyEnvironmentFixture]::Values[$name]
  }
  static [void] SetEnvironmentVariable([string]$name, [string]$value, [string]$target) {
    if ($target -ne 'User') { throw 'Unexpected environment scope' }
    [AgyEnvironmentFixture]::Writes++
    if ([AgyEnvironmentFixture]::Writes -in @(${failWrites.join(",")})) { throw 'fixture-secret simulated failure' }
    if ([string]::IsNullOrEmpty($value)) { [AgyEnvironmentFixture]::Values[$name] = $null }
    else { [AgyEnvironmentFixture]::Values[$name] = $value }
  }
}
try {
${isolated}
} finally {
  [Console]::Out.Write((@{ values = [AgyEnvironmentFixture]::Values; writes = [AgyEnvironmentFixture]::Writes } | ConvertTo-Json -Compress))
}
`;
      result = spawnSync(file, [...args.slice(0, -1), script], options);
      return result;
    },
    snapshot() {
      assert.ok(result, "fixture runner executed");
      assert.ok(!result.error, "fixture PowerShell started");
      return { status: result.status, ...JSON.parse(result.stdout) };
    }
  };
}

test("agy PowerShell writes Unicode and shell metacharacters literally without registry access", { skip: process.platform !== "win32" }, () => {
  const runner = inMemoryRunner();
  writeAgyUserEnvironment(next, { platform: "win32", run: runner.run });
  assert.deepEqual(runner.snapshot(), { status: 0, values: next, writes: 2 });
});

test("agy PowerShell restores the first environment value when the second write fails", { skip: process.platform !== "win32" }, () => {
  const runner = inMemoryRunner({ failWrites: [2] });
  assert.throws(() => writeAgyUserEnvironment(next, { platform: "win32", run: runner.run }), /Could not update/);
  assert.deepEqual(runner.snapshot(), { status: 1, values: prior, writes: 3 });
});

test("agy PowerShell leaves both original values intact if the first write fails", { skip: process.platform !== "win32" }, () => {
  const runner = inMemoryRunner({ failWrites: [1] });
  assert.throws(() => writeAgyUserEnvironment(next, { platform: "win32", run: runner.run }), /Could not update/);
  assert.deepEqual(runner.snapshot(), { status: 1, values: prior, writes: 1 });
});

test("agy PowerShell reports rollback failure and preserves untouched values", { skip: process.platform !== "win32" }, () => {
  const runner = inMemoryRunner({ failWrites: [2, 3] });
  assert.throws(() => writeAgyUserEnvironment(next, { platform: "win32", run: runner.run }), /Automatic rollback also failed/);
  assert.deepEqual(runner.snapshot(), { status: 2, values: { ...prior, GEMINI_API_KEY: next.GEMINI_API_KEY }, writes: 3 });
});
