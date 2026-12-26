import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const WINDOWS_SHUTDOWN_MESSAGE = "__ts_gate_watch_shutdown__";

const WIN_SHIM_FILE = import.meta.url.endsWith(".ts")
  ? "./win-signal-shim.ts"
  : "./win-signal-shim.js";
const WIN_SHIM_URL = new URL(WIN_SHIM_FILE, import.meta.url).href;

export interface ChildSupervisorOptions {
  /** Entry TypeScript file to execute with Node.js. */
  entry: string;
  /** TypeScript runtime (default: "node"). */
  runtime?: "node" | "tsx" | undefined;
  /** Custom TypeScript project path, if one was explicitly selected. */
  project?: string | undefined;
  /** Optional path to `--env-file=<path>`. */
  envFile?: string | undefined;
  /** Additional arguments appended after the entry file. */
  nodeArgs?: readonly string[] | undefined;
  /** Graceful SIGTERM wait before SIGKILL fallback in milliseconds (default: 10000). */
  killTimeoutMs?: number | undefined;
  /** Working directory for the child process. */
  cwd?: string | undefined;
  /** Extra environment variables merged into `process.env`. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Called whenever a child process exits (unexpectedly or during stop). */
  onExit?:
    | ((
        code: number | null,
        signal: NodeJS.Signals | null,
        expected: boolean,
        error?: Error,
      ) => void)
    | undefined;
  /** Called before a graceful shutdown attempt begins. */
  onGracefulShutdown?: ((killTimeoutMs: number) => void) | undefined;
  /** Called immediately before the child is force-killed. */
  onForceKill?: ((reason: "timeout" | "forced") => void) | undefined;
}

export function resolveTsxImportUrl(cwd: string): string {
  try {
    const require = createRequire(path.join(path.resolve(cwd), "package.json"));
    return pathToFileURL(require.resolve("tsx/esm")).href;
  } catch (error) {
    throw new Error(
      `tsx is not installed in the project at ${path.resolve(cwd)}. Run: npm install -D tsx`,
      { cause: error },
    );
  }
}

export function buildChildProcessSpec(
  options: ChildSupervisorOptions,
  platform: NodeJS.Platform = process.platform,
  tsxImportUrl?: string,
): {
  file: string;
  args: string[];
  options: Pick<SpawnOptions, "stdio" | "cwd" | "env" | "detached">;
} {
  const isWindows = platform === "win32";
  const args: string[] = [];
  if (isWindows) {
    args.push(`--import=${WIN_SHIM_URL}`);
  }
  if (options.runtime === "tsx") {
    args.push(`--import=${tsxImportUrl ?? resolveTsxImportUrl(options.cwd ?? process.cwd())}`);
  }
  if (options.envFile !== undefined) {
    args.push(`--env-file=${options.envFile}`);
  }
  args.push(options.entry, ...(options.nodeArgs ?? []));

  let env = options.env !== undefined ? { ...process.env, ...options.env } : process.env;
  if (options.runtime === "tsx" && options.project !== undefined) {
    env = { ...env, TSX_TSCONFIG_PATH: options.project };
  }

  const stdio: ["inherit", "inherit", "inherit", "ipc"] | "inherit" = isWindows
    ? ["inherit", "inherit", "inherit", "ipc"]
    : "inherit";

  return {
    file: process.execPath,
    args,
    options: {
      stdio,
      cwd: options.cwd,
      env,
      detached: !isWindows,
    },
  };
}

function sendSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;

  if (process.platform === "win32") {
    if (signal === "SIGKILL") {
      // Escalate to tree-kill on Windows so spawned grandchildren are cleaned up too.
      try {
        const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Child already exited.
          }
        });
        return;
      } catch {
        // Fall through to child.kill.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Child may have already exited.
    }
    return;
  }

  // On POSIX, children are spawned detached so `-pid` targets the entire process group.
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Child may have already exited.
    }
  }
}

/**
 * Manages the lifecycle of the supervised Node.js child process.
 *
 * - On POSIX, spawns detached and sends `SIGTERM` **once** to the process
 *   group, awaits `'exit'`, and falls back to `SIGKILL` after `killTimeoutMs`.
 * - On Windows, attaches an IPC channel + lightweight `--import` shim so
 *   `stop()` can trigger the child's `SIGTERM` (or `SIGINT`) handlers
 *   gracefully with zero code changes in the app, falling back to
 *   `taskkill /pid <pid> /t /f` after `killTimeoutMs`.
 */
export class ChildSupervisor {
  private readonly entry: string;
  private readonly runtime: "node" | "tsx";
  private readonly project: string | undefined;
  private readonly tsxImportUrl: string | undefined;
  private readonly envFile: string | undefined;
  private readonly nodeArgs: readonly string[];
  private readonly killTimeoutMs: number;
  private readonly cwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly onExit: ChildSupervisorOptions["onExit"];
  private readonly onGracefulShutdown: ChildSupervisorOptions["onGracefulShutdown"];
  private readonly onForceKill: ChildSupervisorOptions["onForceKill"];

  private child: ChildProcess | undefined;
  private exitPromise: Promise<void> | undefined;
  private stoppingChild: ChildProcess | undefined;
  private stopPromise: Promise<void> | undefined;

  constructor(options: ChildSupervisorOptions) {
    this.entry = options.entry;
    this.runtime = options.runtime ?? "node";
    this.project = options.project;
    this.tsxImportUrl =
      this.runtime === "tsx" ? resolveTsxImportUrl(options.cwd ?? process.cwd()) : undefined;
    this.envFile = options.envFile;
    this.nodeArgs = options.nodeArgs ?? [];
    this.killTimeoutMs = options.killTimeoutMs ?? 10_000;
    this.cwd = options.cwd;
    this.env = options.env;
    this.onExit = options.onExit;
    this.onGracefulShutdown = options.onGracefulShutdown;
    this.onForceKill = options.onForceKill;
  }

  /**
   * Returns true if a child process is currently alive.
   */
  isRunning(): boolean {
    return (
      this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null
    );
  }

  /**
   * Returns the active child PID if running.
   */
  get pid(): number | undefined {
    return this.isRunning() ? this.child?.pid : undefined;
  }

  /**
   * Spawns the child Node.js process. Callers must ensure any previous child
   * has been stopped via `stop()` first.
   */
  start(): void {
    if (this.isRunning()) {
      throw new Error("Cannot start child process while a previous child is still running.");
    }

    const spec = buildChildProcessSpec(
      {
        entry: this.entry,
        runtime: this.runtime,
        project: this.project,
        envFile: this.envFile,
        nodeArgs: this.nodeArgs,
        cwd: this.cwd,
        env: this.env,
      },
      process.platform,
      this.tsxImportUrl,
    );
    const child = spawn(spec.file, spec.args, spec.options);

    this.child = child;
    this.exitPromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
        if (settled) return;
        settled = true;
        child.off("exit", onExit);
        child.off("error", onError);
        const expected = this.stoppingChild === child;
        if (this.child === child) {
          this.child = undefined;
          this.exitPromise = undefined;
        }
        if (this.stoppingChild === child) {
          this.stoppingChild = undefined;
        }
        resolve();
        try {
          this.onExit?.(code, signal, expected, error);
        } catch {
          // Public callbacks must not affect process exit or supervisor shutdown.
        }
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        done(code, signal);
      };
      const onError = (err: Error) => {
        done(child.exitCode, child.signalCode, err);
      };

      child.once("exit", onExit);
      child.once("error", onError);
    });
  }

  /**
   * Force-kills the active child process immediately (used on second Ctrl+C).
   */
  forceKill(): void {
    if (this.child !== undefined && this.isRunning()) {
      try {
        this.onForceKill?.("forced");
      } catch {
        // Lifecycle callbacks must not affect force-kill behavior.
      }
      sendSignal(this.child, "SIGKILL");
    }
  }

  /**
   * Stops the currently running child process, if any.
   *
   * On POSIX sends `SIGTERM` once; on Windows sends a graceful IPC shutdown
   * message so `process.on("SIGTERM" | "SIGINT")` handlers run. Awaits `'exit'`
   * and escalates to `SIGKILL` after `killTimeoutMs`.
   */
  async stop(): Promise<void> {
    if (this.stopPromise !== undefined) {
      return this.stopPromise;
    }

    const child = this.child;
    const exitPromise = this.exitPromise;
    if (child === undefined || exitPromise === undefined) {
      this.child = undefined;
      this.exitPromise = undefined;
      return;
    }

    if (!this.isRunning()) {
      // Wait for the pending exit event to settle before returning.
      await exitPromise;
      return;
    }

    this.stoppingChild = child;
    this.stopPromise = this.terminateChild(child, exitPromise).finally(() => {
      this.stopPromise = undefined;
    });
    return this.stopPromise;
  }

  private async terminateChild(child: ChildProcess, exitPromise: Promise<void>): Promise<void> {
    let killTimer: NodeJS.Timeout | undefined;
    try {
      try {
        this.onGracefulShutdown?.(this.killTimeoutMs);
      } catch {
        // Lifecycle callbacks must not affect graceful shutdown.
      }
      if (process.platform === "win32" && child.connected) {
        try {
          child.send(WINDOWS_SHUTDOWN_MESSAGE);
        } catch {
          sendSignal(child, "SIGTERM");
        }
      } else {
        sendSignal(child, "SIGTERM");
      }

      const timeoutPromise = new Promise<void>((resolve) => {
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (child.exitCode === null && child.signalCode === null) {
            try {
              this.onForceKill?.("timeout");
            } catch {
              // Lifecycle callbacks must not affect force-kill behavior.
            }
            sendSignal(child, "SIGKILL");
          }
          resolve();
        }, this.killTimeoutMs);
      });

      await Promise.race([exitPromise, timeoutPromise]);
      // Always wait for the actual exit event after sending SIGKILL.
      await exitPromise;
    } finally {
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
    }
  }
}
