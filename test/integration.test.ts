import assert from "node:assert/strict";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it, mock } from "node:test";
import { startWatch } from "../src/index.ts";
import type { CheckResult, WatchBatch, WatchHandle } from "../src/types.ts";
import {
  cleanupWithRetry,
  createFixtureApp,
  fetchJson,
  isPortClosed,
  silentLogger,
  waitFor,
} from "./helpers.ts";

const timeout = { timeout: 90_000 };

interface ServerResponse {
  readonly greeting: string;
  readonly pid: number;
  readonly args: string[];
  readonly port: number;
}

async function readServer(app: Awaited<ReturnType<typeof createFixtureApp>>) {
  const port = app.readPort();
  if (port === undefined) return undefined;
  return fetchJson<ServerResponse>(`http://127.0.0.1:${port}/`);
}

function appDiagnostics(
  app: Awaited<ReturnType<typeof createFixtureApp>>,
  logs: readonly string[],
  checks: readonly { result: CheckResult; batch: WatchBatch | undefined }[],
) {
  return { port: app.readPort(), logs, checks: checks.map(({ result }) => result.formatted) };
}

async function closeHandle(handle: WatchHandle | undefined): Promise<void> {
  await handle?.stop();
}

describe("watch lifecycle integration", () => {
  it("starts the child even if the onCheck callback throws", timeout, async (t) => {
    const app = await createFixtureApp();
    let handle: WatchHandle | undefined;
    t.after(async () => {
      await closeHandle(handle);
      await app.cleanup();
    });

    handle = await startWatch({
      entry: app.entryFile,
      project: app.tsconfigFile,
      watchDirs: [app.srcDir],
      cwd: app.dir,
      handleSignals: false,
      color: false,
      logger: silentLogger(),
      onCheck: () => {
        throw new Error("callback failed");
      },
    });
    await handle.ready;

    const response = await waitFor(() => readServer(app), {
      label: "HTTP server after throwing onCheck callback",
      diagnostics: () => ({ result: handle?.lastCheckResult }),
    });
    assert.equal(response.greeting, "default");
  });

  it("colors the default logger prefix when color is enabled", timeout, async (t) => {
    const app = await createFixtureApp();
    const output: string[] = [];
    const logMock = mock.method(console, "log", (...args: unknown[]) => {
      output.push(args.map(String).join(" "));
    });
    let handle: WatchHandle | undefined;
    t.after(async () => {
      logMock.mock.restore();
      await closeHandle(handle);
      await app.cleanup();
    });
    handle = await startWatch({
      entry: app.entryFile,
      project: app.tsconfigFile,
      watchDirs: [app.srcDir],
      cwd: app.dir,
      color: true,
      handleSignals: false,
    });
    await handle.ready;
    assert.ok(output.some((line) => line.includes("\x1b[36m[ts-gate-watch]\x1b[0m")));
  });

  it("starts with env values and forwards node arguments", timeout, async (t) => {
    const app = await createFixtureApp();
    let handle: WatchHandle | undefined;
    t.after(async () => {
      await closeHandle(handle);
      await app.cleanup();
    });

    app.writeEnv("PORT=0\nGREETING=from-env\n");
    handle = await startWatch({
      entry: app.entryFile,
      project: app.tsconfigFile,
      envFile: app.envFile,
      watchDirs: [app.srcDir],
      nodeArgs: ["--forwarded=value"],
      cwd: app.dir,
      color: false,
      handleSignals: false,
      logger: silentLogger(),
    });
    await handle.ready;
    const response = await waitFor(() => readServer(app), {
      label: "HTTP server after clean startup",
      diagnostics: () => ({ port: app.readPort(), result: handle?.lastCheckResult }),
    });
    assert.equal(response.greeting, "from-env");
    assert.deepEqual(response.args, ["--forwarded=value"]);
    assert.equal(handle.lastCheckResult?.ok, true);
  });

  it("does not start a child when the initial type check fails", timeout, async (t) => {
    const app = await createFixtureApp();
    const logs: string[] = [];
    const exits: number[] = [];
    let handle: WatchHandle | undefined;
    t.after(async () => {
      await closeHandle(handle);
      await app.cleanup();
    });
    app.writeHelper(`export function getGreeting(): string { return 123; }\n`);
    handle = await startWatch({
      entry: app.entryFile,
      project: app.tsconfigFile,
      watchDirs: [app.srcDir],
      cwd: app.dir,
      handleSignals: false,
      color: false,
      logger: silentLogger(logs),
      onChildExit: (code) => exits.push(code ?? -1),
    });
    await handle.ready;
    assert.equal(handle.lastCheckResult?.ok, false);
    assert.equal(handle.isChildRunning, false);
    assert.equal(app.readPort(), undefined);
    assert.deepEqual(exits, []);
    assert.ok(logs.some((message) => message.includes("Server not started")));
  });

  it("gates a running server on errors, ignores env-only restart while failing, and recovers on its port", timeout, async (t) => {
    const app = await createFixtureApp();
    const logs: string[] = [];
    const checks: { result: CheckResult; batch: WatchBatch | undefined }[] = [];
    const exits: number[] = [];
    let handle: WatchHandle | undefined;
    t.after(async () => {
      await closeHandle(handle);
      await app.cleanup();
    });
    handle = await startWatch({
      entry: app.entryFile,
      project: app.tsconfigFile,
      envFile: app.envFile,
      watchDirs: [app.srcDir],
      cwd: app.dir,
      delayMs: 40,
      killTimeoutMs: 2_000,
      handleSignals: false,
      color: false,
      logger: silentLogger(logs),
      onCheck: (result, batch) => checks.push({ result, batch }),
      onChildExit: (code) => exits.push(code ?? -1),
    });
    await handle.ready;
    const first = await waitFor(() => readServer(app), {
      label: "initial gated server response",
      diagnostics: () => appDiagnostics(app, logs, checks),
    });

    const checksBeforeError = checks.length;
    app.writeHelper(`export function getGreeting(): string { return 123; }\n`);
    await waitFor(() => checks.length > checksBeforeError && checks.at(-1)?.result.ok === false, {
      label: "type error check cycle",
      diagnostics: () => appDiagnostics(app, logs, checks),
    });
    const failed = checks.at(-1)?.result;
    assert.ok(failed?.diagnostics.some((diagnostic) => diagnostic.category === "error" && diagnostic.code === 2322));
    assert.equal(handle.isChildRunning, false);
    assert.equal(await isPortClosed(first.port), true);
    assert.ok(exits.includes(42), `Expected graceful child shutdown, exits: ${JSON.stringify(exits)}`);

    const beforeEnv = checks.length;
    app.writeEnv("PORT=0\nGREETING=must-not-run\n");
    await waitFor(() => checks.length > beforeEnv, {
      label: "env change while type check fails",
      diagnostics: () => appDiagnostics(app, logs, checks),
    });
    assert.equal(handle.isChildRunning, false);
    assert.equal(checks.at(-1)?.result.ok, false);

    const beforeFix = checks.length;
    app.writeHelper(`export function getGreeting(): string { return (process.env.GREETING ?? "") + "-fixed"; }\n`);
    await waitFor(() => checks.length > beforeFix && checks.at(-1)?.result.ok === true, {
      label: "type error recovery check",
      diagnostics: () => appDiagnostics(app, logs, checks),
    });
    const recovered = await waitFor(() => readServer(app), {
      label: "server recovery on the reserved fixture port",
      diagnostics: () => appDiagnostics(app, logs, checks),
    });
    assert.equal(recovered.greeting, "must-not-run-fixed");
    assert.equal(recovered.port, first.port, "Recovery should reuse the released port");
    assert.notEqual(recovered.pid, first.pid);
  });

  it("runs non-erasable TypeScript with tsx and preserves gated graceful restarts", timeout, async (t) => {
    const app = await createFixtureApp();
    const exits: number[] = [];
    const checks: CheckResult[] = [];
    const logs: string[] = [];
    let handle: WatchHandle | undefined;
    t.after(async () => {
      await closeHandle(handle);
      await app.cleanup();
    });

    const config = JSON.parse(readFileSync(app.tsconfigFile, "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    config.compilerOptions.module = "esnext";
    config.compilerOptions.moduleResolution = "bundler";
    config.compilerOptions.paths = { "@config/*": ["./src/*"] };
    delete config.compilerOptions.erasableSyntaxOnly;
    writeFileSync(app.tsconfigFile, JSON.stringify(config, null, 2));

    const entry = readFileSync(app.entryFile, "utf8").replace(
      '"./greeting.ts"',
      '"./greeting"',
    ).replace(
      'import { getGreeting } from "./greeting";',
      'import { getGreeting } from "./greeting";\nimport { configuredSuffix } from "@config/configured";',
    ).replace(
      "greeting: getGreeting(),",
      "greeting: getGreeting() + configuredSuffix,",
    );
    writeFileSync(app.entryFile, entry);
    writeFileSync(
      path.join(app.srcDir, "configured.ts"),
      'export const configuredSuffix = "-configured";\n',
    );
    app.writeHelper(`export enum GreetingKind { Default = "default" }
class GreetingValue {
  constructor(public value: string) {}
}
export function getGreeting(): string {
  return new GreetingValue(process.env.GREETING ?? GreetingKind.Default).value;
}
`);

    const fixtureNodeModules = path.join(app.dir, "node_modules");
    mkdirSync(fixtureNodeModules);
    symlinkSync(
      path.resolve(import.meta.dirname, "../node_modules/tsx"),
      path.join(fixtureNodeModules, "tsx"),
      process.platform === "win32" ? "junction" : "dir",
    );

    handle = await startWatch({
      entry: app.entryFile,
      runtime: "tsx",
      project: app.tsconfigFile,
      envFile: app.envFile,
      watchDirs: [app.srcDir],
      cwd: app.dir,
      delayMs: 40,
      killTimeoutMs: 2_000,
      handleSignals: false,
      color: false,
      logger: silentLogger(logs),
      onCheck: (result) => checks.push(result),
      onChildExit: (code) => exits.push(code ?? -1),
    });
    await handle.ready;

    const first = await waitFor(() => readServer(app), {
      label: "tsx server startup with enum and parameter property",
      diagnostics: () => appDiagnostics(app, [], checks.map((result) => ({ result, batch: undefined }))),
    });
    assert.equal(first.greeting, "hello-v1-configured");

    app.writeHelper(`export enum GreetingKind { Default = "default" }
class GreetingValue {
  constructor(public value: string) {}
}
export function getGreeting(): string {
  return new GreetingValue(process.env.GREETING ?? GreetingKind.Default).value + "-restarted";
}
`);
    const restarted = await waitFor(
      async () => {
        const response = await readServer(app);
        return response?.greeting === "hello-v1-restarted-configured" ? response : undefined;
      },
      {
        label: "graceful tsx child restart",
        diagnostics: () => ({
          port: app.readPort(),
          exits,
          running: handle?.isChildRunning,
          logs,
          checks: checks.map((result) => result.formatted),
        }),
      },
    );
    assert.notEqual(restarted.pid, first.pid);
    assert.ok(exits.includes(42), `Expected graceful restart shutdown, exits: ${JSON.stringify(exits)}`);

    const exitsBeforeTypeError = exits.length;
    app.writeHelper(`export enum GreetingKind { Default = "default" }
class GreetingValue {
  constructor(public value: string) {}
}
export function getGreeting(): string {
  return new GreetingValue(123).value;
}
`);
    await waitFor(() => checks.some((result) => !result.ok), {
      label: "tsx type-error gate",
      diagnostics: () => checks.map((result) => result.formatted),
    });
    assert.equal(handle.isChildRunning, false);
    assert.equal(await isPortClosed(first.port), true);
    assert.ok(
      exits.length > exitsBeforeTypeError && exits.at(-1) === 42,
      `Expected graceful type-error shutdown, exits: ${JSON.stringify(exits)}`,
    );

    app.writeHelper(`export enum GreetingKind { Default = "default" }
class GreetingValue {
  constructor(public value: string) {}
}
export function getGreeting(): string {
  return new GreetingValue(process.env.GREETING ?? GreetingKind.Default).value + "-recovered";
}
`);
    await waitFor(() => checks.at(-1)?.ok === true && checks.length > 1, {
      label: "tsx type-error recovery",
      diagnostics: () => checks.map((result) => result.formatted),
    });
    const recovered = await waitFor(
      async () => {
        const response = await readServer(app);
        return response?.greeting === "hello-v1-recovered-configured" ? response : undefined;
      },
      { label: "tsx server recovery", diagnostics: () => app.readPort() },
    );
    assert.equal(recovered.port, first.port);
    assert.ok(exits.filter((code) => code === 42).length >= 2);
  });

  it("restarts a healthy child when the env file changes", timeout, async (t) => {
    const app = await createFixtureApp();
    let handle: WatchHandle | undefined;
    t.after(async () => {
      await closeHandle(handle);
      await app.cleanup();
    });
    handle = await startWatch({
      entry: app.entryFile,
      project: app.tsconfigFile,
      envFile: app.envFile,
      watchDirs: [app.srcDir],
      cwd: app.dir,
      delayMs: 35,
      handleSignals: false,
      color: false,
      logger: silentLogger(),
    });
    await handle.ready;
    const initial = await waitFor(() => readServer(app), { label: "initial env reload server" });
    app.writeEnv("PORT=0\nGREETING=updated-env\n");
    const updated = await waitFor(
      async () => {
        const response = await readServer(app);
        return response?.greeting === "updated-env" ? response : undefined;
      },
      { label: "updated environment response", diagnostics: () => app.readPort() },
    );
    assert.notEqual(updated.pid, initial.pid);
    assert.equal(updated.port, initial.port);
  });

  it("reinitializes compiler options after a tsconfig save", timeout, async (t) => {
    const app = await createFixtureApp();
    const logs: string[] = [];
    const checks: { result: CheckResult; batch: WatchBatch | undefined }[] = [];
    let handle: WatchHandle | undefined;
    t.after(async () => {
      await closeHandle(handle);
      await app.cleanup();
    });

    const config = JSON.parse(readFileSync(app.tsconfigFile, "utf8")) as {
      compilerOptions: Record<string, unknown>;
      include: string[];
    };
    config.compilerOptions.strict = false;
    writeFileSync(app.tsconfigFile, JSON.stringify(config, null, 2));
    app.writeHelper(`export function getGreeting(): string { return "strict-test"; }\nexport function untyped(value) { return "ok"; }\n`);
    handle = await startWatch({
      entry: app.entryFile,
      project: app.tsconfigFile,
      watchDirs: [app.srcDir],
      cwd: app.dir,
      delayMs: 35,
      handleSignals: false,
      color: false,
      logger: silentLogger(logs),
      onCheck: (result, batch) => checks.push({ result, batch }),
    });
    await handle.ready;
    assert.equal(checks.at(-1)?.result.ok, true, checks.at(-1)?.result.formatted);

    config.compilerOptions.strict = true;
    writeFileSync(app.tsconfigFile, JSON.stringify(config, null, 2));
    await waitFor(() => checks.some((item) => item.batch?.tsconfigChanged), {
      label: "tsconfig reinitialization",
      diagnostics: () => appDiagnostics(app, logs, checks),
    });
    await waitFor(() => checks.at(-1)?.result.ok === false, {
      label: "new strict compiler option",
      diagnostics: () => appDiagnostics(app, logs, checks),
    });
    assert.ok(checks.at(-1)?.result.diagnostics.some((diagnostic) => diagnostic.code === 7006));
    assert.equal(handle.isChildRunning, false);
  });

  it("coalesces rapid saves without overlapping child instances", timeout, async (t) => {
    const app = await createFixtureApp();
    const logs: string[] = [];
    const checks: { result: CheckResult; batch: WatchBatch | undefined }[] = [];
    let handle: WatchHandle | undefined;
    t.after(async () => {
      await closeHandle(handle);
      await app.cleanup();
    });
    handle = await startWatch({
      entry: app.entryFile,
      project: app.tsconfigFile,
      watchDirs: [app.srcDir],
      cwd: app.dir,
      delayMs: 100,
      handleSignals: false,
      color: false,
      logger: silentLogger(logs),
      onCheck: (result, batch) => checks.push({ result, batch }),
    });
    await handle.ready;
    for (let index = 1; index <= 5; index++) {
      app.writeHelper(`export function getGreeting(): string { return "burst-${index}"; }\n`);
    }
    const response = await waitFor(
      async () => {
        const current = await readServer(app);
        return current?.greeting === "burst-5" ? current : undefined;
      },
      { label: "coalesced save result", diagnostics: () => appDiagnostics(app, logs, checks) },
    );
    assert.equal(response.greeting, "burst-5");
    const changedChecks = checks.filter(({ batch }) => batch !== undefined);
    assert.ok(changedChecks.length >= 1 && changedChecks.length <= 2, `${changedChecks.length} checks`);
    assert.equal(logs.filter((line) => line.includes("Type-checking...")).length, checks.length);
  });

  it("supports WatchHandle async disposal", timeout, async (t) => {
    const app = await createFixtureApp();
    t.after(() => app.cleanup());
    {
      await using handle = await startWatch({
        entry: app.entryFile,
        project: app.tsconfigFile,
        watchDirs: [app.srcDir],
        cwd: app.dir,
        handleSignals: false,
        color: false,
        logger: silentLogger(),
      });
      await handle.ready;
      assert.equal(handle.isRunning, true);
      assert.equal(handle.isChildRunning, true);
    }
  });

  it("stops a running child cleanly without connection-close errors", timeout, async (t) => {
    const app = await createFixtureApp();
    const logs: string[] = [];
    let handle: WatchHandle | undefined;
    t.after(async () => {
      await closeHandle(handle);
      await app.cleanup();
    });
    handle = await startWatch({
      entry: app.entryFile,
      project: app.tsconfigFile,
      watchDirs: [app.srcDir],
      cwd: app.dir,
      handleSignals: false,
      color: false,
      logger: silentLogger(logs),
    });
    await handle.ready;
    const response = await waitFor(() => readServer(app), { label: "server before shutdown" });
    await handle.stop();
    assert.equal(handle.isRunning, false);
    assert.equal(handle.isChildRunning, false);
    assert.equal(await isPortClosed(response.port), true);
    assert.ok(!logs.some((line) => line.includes("Connection is closed.")), logs.join("\n"));
  });

  it("shuts down from SIGINT and SIGTERM on POSIX without orphaned children", timeout, async (t) => {
    if (process.platform === "win32") {
      t.skip("Windows process.kill signals terminate directly; graceful IPC is covered in supervisor tests.");
    }
    const app = await createFixtureApp();
    const cliPath = path.resolve(import.meta.dirname, "../dist/cli.js");
    let cli: ChildProcess | undefined;
    let response: ServerResponse | undefined;
    t.after(async () => {
      if (cli !== undefined && cli.exitCode === null && cli.signalCode === null) {
        const closed = new Promise<void>((resolve) => cli?.once("close", () => resolve()));
        cli.kill("SIGKILL");
        await closed;
      }
      if (response !== undefined && process.platform === "win32") {
        try {
          process.kill(response.pid);
        } catch {
          // The supervised process may already have exited.
        }
      }
      await app.cleanup();
    });

    app.writeEnv("PORT=0\nGREETING=signal-test\n");
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      cli = spawn(
        process.execPath,
        [
          cliPath,
          "--project",
          app.tsconfigFile,
          "--env-file",
          app.envFile,
          "--watch",
          app.srcDir,
          "--delay",
          "30",
          app.entryFile,
        ],
        { cwd: app.dir, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      cli.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      cli.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      response = await waitFor(() => readServer(app), {
        label: `CLI child before ${signal}`,
        diagnostics: () => ({ stdout, stderr, port: app.readPort() }),
      });
      const closed = new Promise<void>((resolve) => cli?.once("close", () => resolve()));
      cli.kill(signal);
      await closed;
      assert.ok(!stderr.includes("Connection is closed."), stderr);
      await waitFor(() => isPortClosed(response!.port), {
        label: `server close after ${signal}`,
        diagnostics: () => ({ stdout, stderr }),
      });
    }
  });

  it("routes SIGINT and SIGTERM through the watcher on Windows", timeout, async (t) => {
    if (process.platform !== "win32") {
      t.skip("Windows watcher signals are delivered through the harness IPC channel.");
    }
    const app = await createFixtureApp();
    const indexUrl = pathToFileURL(path.resolve(import.meta.dirname, "../dist/index.js")).href;
    const harnessFile = path.join(app.dir, "signal-harness.mjs");
    writeFileSync(
      harnessFile,
      `const { startWatch } = await import(${JSON.stringify(indexUrl)});
const [entry, project, envFile, watchDir] = process.argv.slice(2);
await startWatch({
  entry,
  project,
  envFile,
  watchDirs: [watchDir],
  cwd: process.cwd(),
  color: false,
  logger: {
    info() {},
    error(message) { process.stderr.write(message + "\\n"); },
    debug() {},
    raw(message) { process.stderr.write(message); },
  },
});
process.on("message", (message) => {
  if (message && typeof message === "object" && "signal" in message) {
    const signal = message.signal;
    if (signal === "SIGINT" || signal === "SIGTERM") process.emit(signal, signal);
  }
});
process.send?.("ready");
`,
    );

    const workers: ChildProcess[] = [];
    const serverPids = new Map<ChildProcess, number>();
    t.after(async () => {
      for (const worker of workers) {
        if (worker.exitCode === null && worker.signalCode === null) {
          const closed = new Promise<void>((resolve) => worker.once("close", () => resolve()));
          worker.kill("SIGKILL");
          await closed;
          const pid = serverPids.get(worker);
          if (pid !== undefined) {
            try {
              process.kill(pid);
            } catch {
              // The supervised process may already have exited.
            }
          }
        }
      }
      await app.cleanup();
    });

    app.writeEnv("PORT=0\nGREETING=windows-signal-test\n");
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const worker = fork(
        harnessFile,
        [app.entryFile, app.tsconfigFile, app.envFile, app.srcDir],
        { cwd: app.dir, silent: true },
      );
      workers.push(worker);
      let stderr = "";
      worker.stdout?.resume();
      worker.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      const messages: unknown[] = [];
      worker.on("message", (message: unknown) => messages.push(message));
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        worker.once("close", (code, closeSignal) => resolve({ code, signal: closeSignal }));
      });
      await waitFor(() => messages.includes("ready"), {
        label: `Windows watcher ready before ${signal}`,
        diagnostics: () => ({ messages, stderr, port: app.readPort() }),
      });
      const response = await waitFor(() => readServer(app), {
        label: `Windows server before ${signal}`,
        diagnostics: () => ({ messages, stderr, port: app.readPort() }),
      });
      serverPids.set(worker, response.pid);
      worker.send({ signal });
      const result = await exit;
      assert.equal(result.code, signal === "SIGINT" ? 130 : 143);
      assert.ok(!stderr.includes("Connection is closed."), stderr);
      assert.equal(await isPortClosed(response.port), true);
    }
  });

  it("smoke-tests the built package entrypoint and CLI", timeout, async () => {
    const indexUrl = pathToFileURL(path.resolve(import.meta.dirname, "../dist/index.js")).href;
    const library = await import(indexUrl);
    assert.equal(typeof library.startWatch, "function");
    assert.equal(typeof library.TypeChecker, "function");

    const cliPath = path.resolve(import.meta.dirname, "../dist/cli.js");
    const { runProcess } = await import("./helpers.ts");
    const cli = await runProcess(process.execPath, [cliPath, "--help"]);
    assert.equal(cli.code, 0);
    assert.match(cli.stdout, /Usage:/);
  });
});
