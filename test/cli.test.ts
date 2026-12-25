import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { cleanupWithRetry, createTempDir, runProcess } from "./helpers.ts";

const cliPath = path.resolve(import.meta.dirname, "../dist/cli.js");
const timeout = { timeout: 20_000 };

function runCli(args: string[], cwd?: string) {
  const cliUrl = pathToFileURL(cliPath).href;
  const script = `process.argv = ["node", ${JSON.stringify(cliPath)}, ...${JSON.stringify(args)}]; await import(${JSON.stringify(cliUrl)});`;
  return runProcess(process.execPath, ["--input-type=module", "-e", script], cwd);
}

describe("CLI", () => {
  it("prints help and version", timeout, async () => {
    const help = await runCli(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /ts-gate-watch/);
    assert.match(help.stdout, /--runtime <node\|tsx>/);

    const version = await runCli(["--version"]);
    assert.equal(version.code, 0);
    assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);
  });

  it("prints usage to stderr and exits nonzero when the entry is missing", timeout, async () => {
    const result = await runCli([]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Missing required <entry>/);
    assert.match(result.stderr, /Usage:/);
  });

  it("rejects extra positionals with a passthrough hint", timeout, async () => {
    const result = await runCli(["src/index.ts", "unexpected"]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Unexpected extra argument/);
    assert.match(result.stderr, /after "--"/);
  });

  it("rejects invalid runtimes and reports missing optional tsx", timeout, async (t) => {
    const invalid = await runCli(["--runtime", "deno", "src/index.ts"]);
    assert.notEqual(invalid.code, 0);
    assert.match(invalid.stderr, /Invalid value for --runtime/);
    assert.match(invalid.stderr, /Expected "node" or "tsx"/);

    const isolatedProject = createTempDir("ts-gate-cli-runtime-");
    t.after(() => cleanupWithRetry(isolatedProject));
    const missingTsx = await runCli(
      ["--runtime", "tsx", "src/index.ts"],
      isolatedProject,
    );
    assert.notEqual(missingTsx.code, 0);
    assert.match(missingTsx.stderr, /tsx is not installed/);
    assert.match(missingTsx.stderr, /npm install -D tsx/);
  });

  it("rejects malformed delay and kill-timeout values", timeout, async () => {
    for (const value of ["", " ", "-0", "abc"]) {
      const delay = await runCli(["--delay", value, "src/index.ts"]);
      assert.notEqual(delay.code, 0, `--delay ${JSON.stringify(value)} should fail`);
      assert.match(delay.stderr, /--delay/);
    }
    for (const value of ["", " ", "-0", "abc"]) {
      const killTimeout = await runCli(["--kill-timeout", value, "src/index.ts"]);
      assert.notEqual(killTimeout.code, 0, `--kill-timeout ${JSON.stringify(value)} should fail`);
      assert.match(killTimeout.stderr, /--kill-timeout/);
    }
  });

  it("rejects empty path flags and warns about conflicting output options", timeout, async () => {
    for (const args of [
      ["-p", "", "src/index.ts"],
      ["--env-file", "", "src/index.ts"],
    ]) {
      const result = await runCli(args);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /must not be empty/);
    }

    const conflict = await runCli(["--quiet", "--verbose", "src/index.ts"]);
    assert.notEqual(conflict.code, 0);
    assert.match(conflict.stderr, /Cannot use --quiet and --verbose together/);
  });
});
