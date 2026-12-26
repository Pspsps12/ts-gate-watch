import path from "node:path";
import { TypeChecker } from "./checker.ts";
import { ChildSupervisor } from "./supervisor.ts";
import type { CheckResult, Logger, WatchBatch, WatchHandle, WatchOptions } from "./types.ts";
import { ProjectWatcher } from "./watcher.ts";

function colorizeLibraryPrefix(message: string, color: string, enabled: boolean): string {
  if (!enabled) return message;
  return message.replace(/\[ts-gate-watch\]/g, `${color}[ts-gate-watch]\x1b[0m`);
}

function createDefaultLogger(quiet: boolean, verbose: boolean, color: boolean): Logger {
  return {
    info(message: string) {
      if (!quiet) {
        console.log(colorizeLibraryPrefix(message, "\x1b[36m", color));
      }
    },
    error(message: string) {
      console.error(colorizeLibraryPrefix(message, "\x1b[31m", color));
    },
    debug(message: string) {
      if (verbose && !quiet) {
        console.log(colorizeLibraryPrefix(message, "\x1b[90m", color));
      }
    },
    raw(message: string) {
      process.stdout.write(message);
    },
  };
}

function normalizeKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function mergeBatches(a: WatchBatch | undefined, b: WatchBatch): WatchBatch {
  if (a === undefined) return b;
  const seen = new Map<string, string>();
  for (const file of a.files) {
    seen.set(normalizeKey(file), file);
  }
  for (const file of b.files) {
    seen.set(normalizeKey(file), file);
  }
  return {
    files: Array.from(seen.values()),
    envOnly: a.envOnly && b.envOnly,
    tsconfigChanged: a.tsconfigChanged || b.tsconfigChanged,
  };
}

function signalExitCode(signal: NodeJS.Signals): number {
  switch (signal) {
    case "SIGINT":
      return 130;
    case "SIGTERM":
      return 143;
    default:
      return 1;
  }
}

/**
 * Starts the type-gated watch orchestrator tying together `ProjectWatcher`,
 * `TypeChecker`, and `ChildSupervisor` with a serialized state machine.
 */
export async function startWatch(options: WatchOptions): Promise<WatchHandle> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const entry = path.resolve(cwd, options.entry);
  const project = path.resolve(cwd, options.project ?? "tsconfig.json");
  const envFile = options.envFile !== undefined ? path.resolve(cwd, options.envFile) : undefined;
  const watchDirs =
    options.watchDirs !== undefined && options.watchDirs.length > 0
      ? options.watchDirs.map((d) => path.resolve(cwd, d))
      : [path.dirname(entry)];
  const delayMs = options.delayMs ?? 150;
  const killTimeoutMs = options.killTimeoutMs ?? 10_000;
  const clear = options.clear ?? false;
  const quiet = options.quiet ?? false;
  const verbose = options.verbose ?? false;
  const handleSignals = options.handleSignals ?? true;
  const color = options.color ?? Boolean(process.stdout.isTTY);
  const logger = options.logger ?? createDefaultLogger(quiet, verbose, color);

  const checker = new TypeChecker({ project, cwd, color });
  const supervisor = new ChildSupervisor({
    entry,
    runtime: options.runtime,
    project: options.project !== undefined ? project : undefined,
    envFile,
    nodeArgs: options.nodeArgs,
    killTimeoutMs,
    cwd,
    env: options.env,
    onGracefulShutdown: (timeoutMs) => {
      logger.info(
        `[ts-gate-watch] Graceful shutdown attempt started; waiting up to ${timeoutMs}ms for the child to exit.`,
      );
    },
    onForceKill: (reason) => {
      if (reason === "timeout") {
        logger.error(
          "[ts-gate-watch] Graceful shutdown timed out. Force-killing the child with SIGKILL.",
        );
      } else {
        logger.error("[ts-gate-watch] Force-stop requested. Force-killing the child with SIGKILL.");
      }
    },
    onExit: (code, signal, expected, error) => {
      try {
        options.onChildExit?.(code, signal);
      } catch (err) {
        logger.error(
          `[ts-gate-watch] onChildExit callback failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (error !== undefined && !shuttingDown) {
        logger.error(`[ts-gate-watch] Failed to spawn process: ${error.message}`);
      } else if (!expected && !shuttingDown) {
        const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
        logger.error(`[ts-gate-watch] Process exited (${reason}). Waiting for file changes...`);
      } else {
        logger.debug(
          `[ts-gate-watch] Child stopped (${signal ? `signal ${signal}` : `code ${code ?? 0}`}).`,
        );
      }
    },
  });

  let shuttingDown = false;
  let running = true;
  let cycleActive = false;
  let pendingBatch: WatchBatch | undefined;
  let activeCyclePromise: Promise<void> | undefined;
  let lastCheckResult: CheckResult | undefined;
  let stopPromise: Promise<void> | undefined;

  const formatDuration = (ms: number): string => `${ms.toFixed(0)}ms`;

  const runCycle = async (batch: WatchBatch | undefined): Promise<void> => {
    if (shuttingDown) return;

    const envOnlyRestart =
      batch?.envOnly === true &&
      !batch.tsconfigChanged &&
      lastCheckResult?.ok === true;

    if (clear && !envOnlyRestart) {
      process.stdout.write("\x1Bc");
    }

    if (envOnlyRestart) {
      logger.info(`[ts-gate-watch] ${path.basename(envFile ?? ".env")} changed. Restarting...`);
    } else if (batch?.tsconfigChanged === true) {
      logger.info("[ts-gate-watch] tsconfig changed. Reinitializing compiler snapshot...");
    } else if (batch !== undefined) {
      const relList = batch.files
        .slice(0, 3)
        .map((f) => path.relative(cwd, f))
        .join(", ");
      const extra = batch.files.length > 3 ? ` (+${batch.files.length - 3} more)` : "";
      logger.info(`[ts-gate-watch] Change detected: ${relList}${extra}`);
    }

    // Always stop any running child before checking or restarting so stale code never survives.
    const childWasRunning = supervisor.isRunning();
    if (childWasRunning) {
      logger.debug("[ts-gate-watch] Stopping running process...");
      await supervisor.stop();
    }

    if (shuttingDown) return;

    // Fast path: if only --env-file changed (not tsconfig) and last check succeeded, restart directly.
    if (envOnlyRestart) {
      supervisor.start();
      return;
    }

    if (shuttingDown) return;

    // Reset before checking so a thrown error never leaves a stale ok=true for envOnly fast-path.
    lastCheckResult = undefined;
    logger.debug("[ts-gate-watch] Type-checking...");
    const result = await checker.check(batch?.files ?? [], {
      reinitialize: batch?.tsconfigChanged === true,
    });

    if (shuttingDown) return;

    lastCheckResult = result;
    try {
      options.onCheck?.(result, batch);
    } catch (err) {
      logger.error(
        `[ts-gate-watch] onCheck callback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!result.ok) {
      const errorCount = result.diagnostics.filter((d) => d.category === "error").length;
      if (result.formatted.length > 0) {
        logger.raw(result.formatted);
        if (!result.formatted.endsWith("\n")) {
          logger.raw("\n");
        }
      }
      logger.error(
        `[ts-gate-watch] Type-check failed with ${errorCount} error${errorCount === 1 ? "" : "s"} (${formatDuration(result.durationMs)}). Server not started.`,
      );
      return;
    }

    const action = childWasRunning ? "Restarting" : "Starting";
    logger.info(
      `[ts-gate-watch] Type-check passed (${formatDuration(result.durationMs)}). ${action} ${path.relative(cwd, entry)}...`,
    );
    supervisor.start();
  };

  const drainQueue = async (initialBatch: WatchBatch | undefined): Promise<void> => {
    let currentBatch = initialBatch;
    let first = true;
    while (!shuttingDown && (first || currentBatch !== undefined)) {
      first = false;
      try {
        await runCycle(currentBatch);
      } catch (err) {
        if (!shuttingDown) {
          lastCheckResult = undefined;
          logger.error(
            `[ts-gate-watch] Error during cycle: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (shuttingDown) break;
      currentBatch = pendingBatch;
      pendingBatch = undefined;
    }
  };

  const scheduleCycle = (batch: WatchBatch | undefined): Promise<void> => {
    if (shuttingDown) return Promise.resolve();
    if (cycleActive) {
      if (batch !== undefined) {
        pendingBatch = mergeBatches(pendingBatch, batch);
      }
      return activeCyclePromise ?? Promise.resolve();
    }
    cycleActive = true;
    const promise = drainQueue(batch).finally(() => {
      cycleActive = false;
      activeCyclePromise = undefined;
    });
    activeCyclePromise = promise;
    return promise;
  };

  const watcher = new ProjectWatcher({
    watchDirs,
    tsconfigPath: project,
    envFile,
    ignore: options.ignore,
    delayMs,
    cwd,
    onChange: (batch) => {
      void scheduleCycle(batch);
    },
    onError: (err) => {
      logger.error(`[ts-gate-watch] Watcher error: ${err.message}`);
    },
  });

  const stop = async (): Promise<void> => {
    if (stopPromise !== undefined) {
      return stopPromise;
    }
    shuttingDown = true;
    running = false;
    pendingBatch = undefined;
    stopPromise = (async () => {
      if (handleSignals) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      watcher.close();
      await supervisor.stop();
      if (activeCyclePromise !== undefined) {
        await activeCyclePromise.catch(() => {});
      }
      await supervisor.stop();
      await checker.dispose();
    })();
    return stopPromise;
  };

  let signalCount = 0;
  const onSignal = (signal: NodeJS.Signals) => {
    signalCount++;
    if (signalCount > 1) {
      supervisor.forceKill();
      process.exit(signalExitCode(signal));
    }
    logger.info(`\n[ts-gate-watch] Received ${signal}. Shutting down...`);
    stop()
      .then(
        () => process.exit(signalExitCode(signal)),
        (err) => {
          logger.error(
            `[ts-gate-watch] Error during shutdown: ${err instanceof Error ? err.message : String(err)}`,
          );
          process.exit(1);
        },
      );
  };

  if (handleSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  watcher.start();
  const ready = scheduleCycle(undefined);

  return {
    ready,
    get isRunning() {
      return running;
    },
    get isChildRunning() {
      return supervisor.isRunning();
    },
    get lastCheckResult() {
      return lastCheckResult;
    },
    stop,
    async [Symbol.asyncDispose]() {
      await stop();
    },
  };
}
