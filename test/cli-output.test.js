import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { cliEnv, cliPath, mkHome } from "./helpers.js";

const home = mkHome("cli-output");
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const delayedOutput = `
  import { Writable } from "node:stream";
  for (const name of ["stdout", "stderr"]) {
    const destination = process[name];
    const stream = new Writable({
      write(chunk, encoding, done) { setImmediate(() => destination.write(chunk, done)); }
    });
    Object.defineProperty(process, name, { value: stream });
  }
`;

function runWithPendingHandle(args, { delayed = true } = {}) {
  const preload = `
    ${delayed ? delayedOutput : ""}
    setInterval(() => {}, 60000);
    globalThis.fetch = async url => {
      if (String(url).includes("copilot_internal")) return Response.json({ token: "output-fixture" });
      if (String(url).endsWith("/models")) return Response.json({ data: Array.from({ length: 4500 }, (_, index) => ({
        id: "fixture-" + index, supported_endpoints: ["/responses"]
      })) });
      throw new Error("Unexpected request in CLI output fixture");
    };
  `;
  const env = cliEnv(home, { AERIAL_GITHUB_TOKEN: "output-test", AERIAL_LOG_FILE: "", AERIAL_UPSTREAM_PROXY: "" });
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, cliPath, ...args], {
    env, encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024, windowsHide: true
  });
  assert.ifError(result.error);
  return result;
}

for (const delayed of [false, true]) {
  test(`probe writes complete JSON to a ${delayed ? "delayed output stream" : "pipe"} before exiting`, () => {
    const result = runWithPendingHandle(["probe", "--json"], { delayed });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.models.length, 4500);
    assert.equal(report.models.at(-1).id, "fixture-4499");
  });
}

for (const [args, expected] of [
  [["config", "set", "port", "invalid"], /port must be an integer/],
  [["login", "--force"], /AERIAL_GITHUB_TOKEN is set; unset it/]
]) {
  test(`${args[0]} writes its diagnostic to delayed stderr before exiting with failure`, () => {
    const result = runWithPendingHandle(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  });
}
