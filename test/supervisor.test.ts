import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildChildProcessSpec,
  ChildSupervisor,
  WINDOWS_SHUTDOWN_MESSAGE,
} from "../src/supervisor.ts";
import { cleanupWithRetry, waitFor } from "./helpers.ts";

const timeout = { timeout: 20_000 };

function writeChild(dir: string, code: string): string {
  const file = path.join(dir, "child.mjs");
  writeFileSync(file, code);
  return file;
}

describe("ChildSupervisor", () => {
  it("builds native Node launch arguments without a loader", () => {
    const spec = buildChildProcessSpec(
      {
        entry: "src/index.ts",
        runtime: "node",
        envFile: ".env",
        nodeArgs: ["--trace-warnings"],
      },
      "linux",
    );
    assert.equal(spec.file, process.execPath);
    assert.deepEqual(spec.args, ["--env-file=.env", "src/index.ts", "--trace-warnings"]);
    assert.equal(spec.options.stdio, "inherit");
    assert.equal(spec.options.detached, true);
  });

  it("builds tsx launch arguments with platform shim, loader, config, and passthrough order", () => {
    const cwd = process.cwd();
    const project = path.join(cwd, "configs", "tsconfig.json");
    const expectedLoader = pathToFileURL(
      createRequire(path.join(cwd, "package.json")).resolve("tsx/esm"),
    ).href;
    const windows = buildChildProcessSpec(
      {
        entry: "src/index.ts",
        runtime: "tsx",
        project,
        envFile: ".env",
        nodeArgs: ["--trace-warnings"],
        cwd,
      },
      "win32",
    );
    assert.equal(windows.file, process.execPath);
    assert.match(windows.args[0] ?? "", /^--import=file:/);
    assert.match(windows.args[0] ?? "", /win-signal-shim\.ts$/);
    assert.equal(windows.args[1], `--import=${expectedLoader}`);
    assert.deepEqual(windows.args.slice(2), [
      "--env-file=.env",
      "src/index.ts",
      "--trace-warnings",
    ]);
    assert.equal(windows.options.stdio instanceof Array, true);
    assert.equal(
      (windows.options.env as NodeJS.ProcessEnv).TSX_TSCONFIG_PATH,
      project,
    );
    assert.equal(windows.options.detached, false);

    const posix = buildChildProcessSpec(
      { entry: "src/index.ts", runtime: "tsx", cwd },
      "linux",
    );
    assert.deepEqual(posix.args, [`--import=${expectedLoader}`, "src/index.ts"]);
    assert.equal(posix.options.stdio, "inherit");
    assert.equal(posix.options.detached, true);
  });

  it("starts and stops cleanly, exposes pid, and forwards node arguments", timeout, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ts-gate-supervisor-"));
    const resultFile = path.join(dir, "args.json");
    const entry = writeChild(
      dir,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(process.argv.slice(2)));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );
    const gracefulWaits: number[] = [];
    const supervisor = new ChildSupervisor({
      entry,
      cwd: dir,
      nodeArgs: ["--flag=value"],
      onGracefulShutdown: (timeoutMs) => gracefulWaits.push(timeoutMs),
    });
    t.after(async () => {
      await supervisor.stop();
      await cleanupWithRetry(dir);
    });

    supervisor.start();
    assert.equal(supervisor.isRunning(), true);
    assert.ok(supervisor.pid);
    await waitFor(() => {
      try {
        return readFileSync(resultFile, "utf8");
      } catch {
        return undefined;
      }
    }, { label: "child argument capture" });
    assert.deepEqual(JSON.parse(readFileSync(resultFile, "utf8")), ["--flag=value"]);
    await supervisor.stop();
    assert.deepEqual(gracefulWaits, [10_000]);
    assert.equal(supervisor.isRunning(), false);
    assert.equal(supervisor.pid, undefined);
  });

  it("forwards --env-file to the child Node process", timeout, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ts-gate-supervisor-env-"));
    const resultFile = path.join(dir, "env.txt");
    const envFile = path.join(dir, ".env");
    writeFileSync(envFile, "SUPERVISOR_ENV=loaded\n");
    const entry = writeChild(
      dir,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(resultFile)}, process.env.SUPERVISOR_ENV ?? "missing");
`,
    );
    const exits: { code: number | null; signal: NodeJS.Signals | null }[] = [];
    const supervisor = new ChildSupervisor({
      entry,
      cwd: dir,
      envFile,
      onExit: (code, signal) => exits.push({ code, signal }),
    });
    t.after(async () => {
      await supervisor.stop();
      await cleanupWithRetry(dir);
    });
    supervisor.start();
    await waitFor(() => exits.length > 0 || readFileSync(resultFile, "utf8"), {
      label: "env-file child startup",
      diagnostics: () => ({ exits }),
    });
    assert.equal(readFileSync(resultFile, "utf8"), "loaded");
    await waitFor(() => exits.length > 0, { label: "env-file child exit" });
    assert.equal(exits[0]?.code, 0);
  });

  it("waits for asynchronous SIGTERM shutdown to complete", timeout, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ts-gate-supervisor-sigterm-"));
    const entry = writeChild(
      dir,
      `process.on("SIGTERM", () => setTimeout(() => process.exit(42), 40));
setInterval(() => {}, 1000);
`,
    );
    const exits: number[] = [];
    const shutdownAttempts: number[] = [];
    const forceKills: string[] = [];
    const supervisor = new ChildSupervisor({
      entry,
      cwd: dir,
      killTimeoutMs: 2_000,
      onExit: (code) => exits.push(code ?? -1),
      onGracefulShutdown: (timeoutMs) => shutdownAttempts.push(timeoutMs),
      onForceKill: (reason) => forceKills.push(reason),
    });
    t.after(async () => {
      await supervisor.stop();
      await cleanupWithRetry(dir);
    });
    supervisor.start();
    await waitFor(() => supervisor.isRunning(), { label: "signal handler child start" });
    await supervisor.stop();
    assert.deepEqual(exits, [42]);
    assert.deepEqual(shutdownAttempts, [2_000]);
    assert.deepEqual(forceKills, []);
    assert.equal(supervisor.isRunning(), false);
  });

  it("returns promptly for children without signal handlers", timeout, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ts-gate-supervisor-no-handler-"));
    const entry = writeChild(dir, `setInterval(() => {}, 1000);\n`);
    const supervisor = new ChildSupervisor({ entry, cwd: dir, killTimeoutMs: 2_000 });
    t.after(async () => {
      await supervisor.stop();
      await cleanupWithRetry(dir);
    });
    supervisor.start();
    await waitFor(() => supervisor.isRunning(), { label: "unhandled child start" });
    const started = Date.now();
    await supervisor.stop();
    assert.ok(Date.now() - started < 1_500, "Child waited for the kill timeout without a handler");
  });

  it("escalates when a child ignores SIGTERM", timeout, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ts-gate-supervisor-kill-"));
    const entry = writeChild(dir, `process.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`);
    const exits: { code: number | null; signal: NodeJS.Signals | null }[] = [];
    const shutdownAttempts: number[] = [];
    const forceKills: string[] = [];
    const supervisor = new ChildSupervisor({
      entry,
      cwd: dir,
      killTimeoutMs: 100,
      onExit: (code, signal) => exits.push({ code, signal }),
      onGracefulShutdown: (timeoutMs) => shutdownAttempts.push(timeoutMs),
      onForceKill: (reason) => forceKills.push(reason),
    });
    t.after(async () => {
      await supervisor.stop();
      await cleanupWithRetry(dir);
    });
    supervisor.start();
    await waitFor(() => supervisor.isRunning(), { label: "signal-ignoring child start" });
    const started = Date.now();
    await supervisor.stop();
    assert.ok(Date.now() - started >= 80, "Child was killed before the graceful timeout elapsed");
    assert.equal(supervisor.isRunning(), false);
    assert.equal(exits.length, 1);
    assert.ok(exits[0]?.signal === "SIGKILL" || exits[0]?.code !== null);
    assert.deepEqual(shutdownAttempts, [100]);
    assert.deepEqual(forceKills, ["timeout"]);
  });

  it("reports an explicit force-kill request", timeout, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ts-gate-supervisor-force-"));
    const entry = writeChild(dir, `process.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`);
    const forceKills: string[] = [];
    const supervisor = new ChildSupervisor({
      entry,
      cwd: dir,
      onForceKill: (reason) => forceKills.push(reason),
    });
    t.after(async () => {
      await supervisor.stop();
      await cleanupWithRetry(dir);
    });

    supervisor.start();
    await waitFor(() => supervisor.isRunning(), { label: "explicit force-kill child start" });
    supervisor.forceKill();
    await supervisor.stop();

    assert.deepEqual(forceKills, ["forced"]);
  });

  it("surfaces ENOENT spawn errors for an invalid working directory", timeout, async () => {
    const exits: { error: Error | undefined; code: number | null }[] = [];
    const supervisor = new ChildSupervisor({
      entry: process.execPath,
      cwd: path.join(tmpdir(), "missing-ts-gate-cwd"),
      onExit: (code, _signal, _expected, error) => exits.push({ code, error }),
    });
    supervisor.start();
    await waitFor(() => exits.length > 0 && exits[0], {
      label: "invalid cwd spawn error callback",
      diagnostics: () => exits.map(({ error, code }) => ({ error: error?.message, code })),
    });
    assert.equal(exits[0]?.error?.name, "Error");
    assert.match(exits[0]?.error?.message ?? "", /ENOENT/);
    await supervisor.stop();
  });

  it("reports unexpected exit code without restarting the process", timeout, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ts-gate-supervisor-crash-"));
    const entry = writeChild(dir, `process.exit(7);\n`);
    const exits: { code: number | null; signal: NodeJS.Signals | null; expected: boolean }[] = [];
    const supervisor = new ChildSupervisor({
      entry,
      cwd: dir,
      onExit: (code, signal, expected) => exits.push({ code, signal, expected }),
    });
    t.after(async () => {
      await supervisor.stop();
      await cleanupWithRetry(dir);
    });
    supervisor.start();
    await waitFor(() => exits.length > 0, { label: "unexpected child crash" });
    assert.deepEqual(exits, [{ code: 7, signal: null, expected: false }]);
    assert.equal(supervisor.isRunning(), false);
  });

  it("does not let an onExit callback throw block process shutdown", timeout, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ts-gate-supervisor-exit-callback-"));
    const entry = writeChild(dir, `process.on("SIGTERM", () => process.exit(0));\nsetInterval(() => {}, 1000);\n`);
    const supervisor = new ChildSupervisor({
      entry,
      cwd: dir,
      killTimeoutMs: 2_000,
      onExit: () => {
        throw new Error("exit callback failed");
      },
    });
    t.after(async () => {
      await supervisor.stop();
      await cleanupWithRetry(dir);
    });

    supervisor.start();
    await waitFor(() => supervisor.isRunning(), { label: "exit callback child start" });
    await assert.doesNotReject(supervisor.stop());
    assert.equal(supervisor.isRunning(), false);
  });

  it("Windows IPC shim preserves external SIGTERM behavior when there is no app handler", timeout, async (t) => {
    const shim = path.resolve(import.meta.dirname, "../dist/win-signal-shim.js");
    const shimUrl = pathToFileURL(shim).href;
    const dir = mkdtempSync(path.join(tmpdir(), "ts-gate-shim-external-"));
    const entry = writeChild(dir, `process.send?.("ready");\nsetInterval(() => {}, 1000);\n`);
    const child = fork(entry, [], { execArgv: [`--import=${shimUrl}`], silent: true });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
      await cleanupWithRetry(dir);
    });
    child.stdout?.resume();
    child.stderr?.resume();
    await waitFor(
      () => new Promise<boolean>((resolve) =>
        child.once("message", (message) => resolve(message === "ready")),
      ),
      { label: "external signal shim readiness" },
    );
    const exit = new Promise<NodeJS.Signals | null>((resolve) =>
      child.once("exit", (_code, signal) => resolve(signal)),
    );
    child.kill("SIGTERM");
    assert.equal(await exit, "SIGTERM");
  });

  it("Windows IPC shim awaits async SIGTERM handlers and guards SIGINT double dispatch", timeout, async (t) => {
    const shim = path.resolve(import.meta.dirname, "../dist/win-signal-shim.js");
    const shimUrl = pathToFileURL(shim).href;
    const asyncChildDir = mkdtempSync(path.join(tmpdir(), "ts-gate-shim-async-"));
    const asyncEntry = writeChild(
      asyncChildDir,
      `process.on("SIGTERM", () => setTimeout(() => process.exit(43), 50));
process.send?.("ready");
setInterval(() => {}, 1000);
`,
    );
    const asyncChild = fork(asyncEntry, [], { execArgv: [`--import=${shimUrl}`], silent: true });
    const asyncChildClosed = new Promise<void>((resolve) => asyncChild.once("close", () => resolve()));
    t.after(async () => {
      if (asyncChild.exitCode === null && asyncChild.signalCode === null) asyncChild.kill("SIGKILL");
      await asyncChildClosed;
      await cleanupWithRetry(asyncChildDir);
    });
    asyncChild.stdout?.resume();
    asyncChild.stderr?.resume();
    await waitFor(
      () => new Promise<boolean>((resolve) => asyncChild.once("message", (message) => resolve(message === "ready"))),
      { label: "IPC shim readiness" },
    );
    const exit = new Promise<number | null>((resolve) => asyncChild.once("exit", (code) => resolve(code)));
    const started = Date.now();
    asyncChild.send(WINDOWS_SHUTDOWN_MESSAGE);
    assert.equal(await exit, 43);
    assert.ok(Date.now() - started >= 35, "IPC shutdown returned before the async handler completed");

    const guardDir = mkdtempSync(path.join(tmpdir(), "ts-gate-shim-guard-"));
    const guardEntry = writeChild(
      guardDir,
      `let sigint = 0;
let sigterm = 0;
process.on("SIGINT", () => { sigint++; });
process.on("SIGTERM", () => { sigterm++; });
process.on("message", (message) => {
  if (message === "trigger") {
    process.emit("SIGINT", "SIGINT");
    process.send?.("sigint-ready");
  } else if (message === ${JSON.stringify(WINDOWS_SHUTDOWN_MESSAGE)}) {
    process.send?.({ sigint, sigterm });
  } else if (message === "finish") {
    process.send?.("finishing");
    process.exit(0);
  }
});
process.send?.("ready");
setInterval(() => {}, 1000);
`,
    );
    const guardChild = fork(guardEntry, [], { execArgv: [`--import=${shimUrl}`], silent: true });
    const guardChildClosed = new Promise<void>((resolve) => guardChild.once("close", () => resolve()));
    t.after(async () => {
      if (guardChild.exitCode === null && guardChild.signalCode === null) guardChild.kill("SIGKILL");
      await guardChildClosed;
      await cleanupWithRetry(guardDir);
    });
    guardChild.stdout?.resume();
    guardChild.stderr?.resume();
    const messages: unknown[] = [];
    guardChild.on("message", (message: unknown) => messages.push(message));
    await waitFor(() => messages.includes("ready"), { label: "double-fire shim readiness" });
    guardChild.send("trigger");
    await waitFor(() => messages.includes("sigint-ready"), {
      label: "SIGINT shim signal dispatch",
      diagnostics: () => messages,
    });
    guardChild.send(WINDOWS_SHUTDOWN_MESSAGE);
    await waitFor(
      () => messages.find((message) => typeof message === "object" && message !== null),
      { label: "double-fire guard result", diagnostics: () => messages },
    );
    assert.deepEqual(messages.find((message) => typeof message === "object"), { sigint: 1, sigterm: 0 });
    guardChild.send("finish");
    await waitFor(() => messages.includes("finishing"), {
      timeoutMs: 3_000,
      label: "double-fire child finish message",
      diagnostics: () => messages,
    });
    await guardChildClosed;
  });
});
