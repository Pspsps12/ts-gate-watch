import { existsSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  API,
  DiagnosticCategory,
  flattenDiagnosticMessage,
  formatDiagnostics,
  formatDiagnosticsWithColorAndContext,
  sortAndDeduplicateDiagnostics,
  type ConfiguredProjectId,
  type Diagnostic,
  type Project,
  type Snapshot,
} from "typescript/async";
import type { CheckOptions, CheckResult, FormattedDiagnostic } from "./types.ts";

export interface TypeCheckerOptions {
  /** Path to tsconfig.json. */
  project: string;
  /** Working directory for the compiler server. */
  cwd?: string | undefined;
  /** Enable ANSI colors in formatted diagnostic output. */
  color?: boolean | undefined;
}

function normalizePathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function categoryToString(category: number): FormattedDiagnostic["category"] {
  switch (category) {
    case DiagnosticCategory.Error:
      return "error";
    case DiagnosticCategory.Warning:
      return "warning";
    case DiagnosticCategory.Suggestion:
      return "suggestion";
    default:
      return "message";
  }
}

function toFormattedDiagnostic(diagnostic: Diagnostic): FormattedDiagnostic {
  return {
    file: diagnostic.fileName,
    line: diagnostic.startPosition !== undefined ? diagnostic.startPosition.line + 1 : undefined,
    column:
      diagnostic.startPosition !== undefined ? diagnostic.startPosition.character + 1 : undefined,
    code: diagnostic.code,
    category: categoryToString(diagnostic.category),
    source: diagnostic.source && diagnostic.source.length > 0 ? diagnostic.source : "TS",
    message: flattenDiagnosticMessage(diagnostic, "\n"),
  };
}

/**
 * Persistent TypeScript 7.1+ programmatic compiler wrapper.
 *
 * Keeps a single warm Go compiler process (`API`) and active `Snapshot`
 * alive across edits. Operations are serialized so concurrent callers cannot
 * leak compiler processes or dispose snapshots mid-check. Always shuts down
 * cleanly via `dispose()` or `[Symbol.asyncDispose]()`.
 */
export class TypeChecker implements AsyncDisposable {
  readonly projectPath: string;
  readonly cwd: string;
  private readonly color: boolean;
  private api: API | undefined;
  private snapshot: Snapshot | undefined;
  private knownSourceFiles = new Set<string>();
  private opQueue: Promise<void> = Promise.resolve();
  private disposed = false;
  private disposePromise: Promise<void> | undefined;

  constructor(options: TypeCheckerOptions) {
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.projectPath = path.resolve(this.cwd, options.project);
    this.color = options.color ?? Boolean(process.stdout.isTTY);
  }

  /**
   * Initializes the warm TS 7.1 client and creates the initial project snapshot.
   */
  async init(): Promise<void> {
    this.ensureNotDisposed();
    return this.runSerialized(async () => {
      await this.initInternal();
    });
  }

  /**
   * Drops the active snapshot and opens a fresh one for the project config
   * with full invalidation so updated `tsconfig.json` options take effect.
   */
  async reinitialize(): Promise<void> {
    this.ensureNotDisposed();
    return this.runSerialized(async () => {
      await this.reinitializeInternal([]);
    });
  }

  /**
   * Runs a type-check using the warm TS 7.1 compiler client.
   *
   * Because TypeScript 7.1.2's `snapshot.update({ fileNotifications })` can
   * retain stale cached file contents for an already-loaded configured project,
   * this creates a new snapshot on the same warm `API` client with
   * `fileNotifications` (`created` / `changed` / `deleted` / `invalidateAll`)
   * and disposes the previous snapshot cleanly.
   */
  async check(changedFiles: readonly string[] = [], options?: CheckOptions): Promise<CheckResult> {
    this.ensureNotDisposed();
    return this.runSerialized(async () => {
      const start = performance.now();

      try {
        if (options?.reinitialize === true) {
          await this.reinitializeInternal(changedFiles);
        } else if (
          this.api === undefined ||
          this.snapshot === undefined ||
          this.snapshot.isDisposed()
        ) {
          await this.initInternal();
        } else if (changedFiles.length > 0 || options?.invalidateAll === true) {
          await this.updateSnapshot(changedFiles, options?.invalidateAll === true);
        }

        this.ensureNotDisposed();
        const api = this.api;
        const snapshot = this.snapshot;
        if (api === undefined || snapshot === undefined) {
          throw new Error("TypeChecker failed to initialize compiler snapshot.");
        }

        const project = await this.getProject(snapshot);
        this.ensureNotDisposed();

        const diagnostics = await this.collectDiagnostics(api, project);
        this.ensureNotDisposed();

        await this.refreshKnownSourceFiles(project);

        const deduped = sortAndDeduplicateDiagnostics(diagnostics);
        const formatted =
          deduped.length === 0
            ? ""
            : this.color
              ? formatDiagnosticsWithColorAndContext(deduped, api)
              : formatDiagnostics(deduped, api);
        const structured = deduped.map(toFormattedDiagnostic);
        const ok = !deduped.some((d) => d.category === DiagnosticCategory.Error);
        const durationMs = Math.round((performance.now() - start) * 100) / 100;

        return {
          ok,
          diagnostics: structured,
          formatted,
          durationMs,
        };
      } catch (err) {
        // Reset client/snapshot on unexpected compiler crash so the next check recovers cleanly.
        if (!this.disposed && this.isFatalClientError(err)) {
          await this.resetClient();
        }
        throw err;
      }
    });
  }

  /**
   * Disposes the active snapshot and closes the underlying TS 7.1 compiler process.
   * Idempotent and safe to call multiple times.
   */
  async dispose(): Promise<void> {
    if (this.disposePromise !== undefined) {
      return this.disposePromise;
    }
    this.disposed = true;
    this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.opQueue.then(fn, fn);
    this.opQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async initInternal(): Promise<void> {
    this.ensureNotDisposed();
    if (this.snapshot !== undefined && !this.snapshot.isDisposed()) {
      return;
    }
    if (this.api === undefined) {
      this.api = new API({ cwd: this.cwd });
    }
    const created = await this.api.createSnapshot({
      openProjects: [this.projectPath],
    });
    if (this.disposed) {
      await created.dispose().catch(() => {});
      this.ensureNotDisposed();
    }
    this.snapshot = created;
  }

  private async reinitializeInternal(changedFiles: readonly string[]): Promise<void> {
    this.ensureNotDisposed();
    if (this.api === undefined) {
      await this.initInternal();
      return;
    }

    const previous = this.snapshot;
    this.snapshot = undefined;
    if (previous !== undefined && !previous.isDisposed()) {
      await previous.dispose().catch(() => {});
    }
    this.ensureNotDisposed();

    const fileNotifications = this.buildFileNotifications(changedFiles, true);
    if (existsSync(this.projectPath)) {
      const projectKey = normalizePathKey(this.projectPath);
      const changed = fileNotifications.changed ?? [];
      if (!changed.some((f) => normalizePathKey(f) === projectKey)) {
        changed.push(this.projectPath);
      }
      fileNotifications.changed = changed;
    }

    const next = await this.api.createSnapshot({
      openProjects: [this.projectPath],
      fileNotifications,
    });
    if (this.disposed) {
      await next.dispose().catch(() => {});
      this.ensureNotDisposed();
    }
    this.snapshot = next;
  }

  private async disposeInternal(): Promise<void> {
    // Wait for any in-flight serialized operation to finish before tearing down.
    await this.opQueue.catch(() => {});
    await this.resetClient();
  }

  private async resetClient(): Promise<void> {
    const snapshot = this.snapshot;
    const api = this.api;
    this.snapshot = undefined;
    this.api = undefined;
    this.knownSourceFiles.clear();

    try {
      if (snapshot !== undefined && !snapshot.isDisposed()) {
        await snapshot.dispose();
      }
    } catch (err) {
      if (!this.isFatalClientError(err)) {
        throw err;
      }
    } finally {
      if (api !== undefined) {
        try {
          await api.close();
        } catch (err) {
          if (!this.isFatalClientError(err)) {
            throw err;
          }
        }
      }
    }
  }

  private buildFileNotifications(
    changedFiles: readonly string[],
    invalidateAll: boolean,
  ): {
    invalidateAll?: boolean;
    changed?: string[];
    created?: string[];
    deleted?: string[];
  } {
    const changed: string[] = [];
    const created: string[] = [];
    const deleted: string[] = [];

    for (const file of changedFiles) {
      const resolved = path.resolve(this.cwd, file);
      if (existsSync(resolved)) {
        const key = normalizePathKey(resolved);
        if (this.knownSourceFiles.size > 0 && !this.knownSourceFiles.has(key)) {
          created.push(resolved);
        } else {
          changed.push(resolved);
        }
      } else {
        deleted.push(resolved);
      }
    }

    return {
      ...(invalidateAll ? { invalidateAll: true } : {}),
      ...(changed.length > 0 ? { changed } : {}),
      ...(created.length > 0 ? { created } : {}),
      ...(deleted.length > 0 ? { deleted } : {}),
    };
  }

  private async updateSnapshot(
    changedFiles: readonly string[],
    invalidateAll: boolean,
  ): Promise<void> {
    const api = this.api;
    const previous = this.snapshot;
    if (api === undefined || previous === undefined) {
      await this.initInternal();
      return;
    }

    const fileNotifications = this.buildFileNotifications(changedFiles, invalidateAll);
    const next = await api.createSnapshot({
      openProjects: [this.projectPath],
      fileNotifications,
    });
    if (this.disposed) {
      await next.dispose().catch(() => {});
      this.ensureNotDisposed();
    }

    this.snapshot = next;
    if (!previous.isDisposed()) {
      await previous.dispose().catch(() => {});
    }
  }

  private async getProject(snapshot: Snapshot): Promise<Project<ConfiguredProjectId>> {
    const existing = snapshot.getConfiguredProject(this.projectPath);
    if (existing !== undefined) {
      return existing;
    }
    await this.reinitializeInternal([]);
    const refreshed = this.snapshot?.getConfiguredProject(this.projectPath);
    if (refreshed === undefined) {
      throw new Error(`Could not load TypeScript project: ${this.projectPath}`);
    }
    return refreshed;
  }

  private async refreshKnownSourceFiles(project: Project<ConfiguredProjectId>): Promise<void> {
    try {
      const names = await project.program.getSourceFileNames();
      this.knownSourceFiles = new Set(names.map((name) => normalizePathKey(name)));
    } catch {
      // Non-fatal: fall back to treating edits as `changed`.
    }
  }

  private async collectDiagnostics(
    api: API,
    project: Project<ConfiguredProjectId>,
  ): Promise<Diagnostic[]> {
    const program = project.program;
    let configP: Promise<readonly Diagnostic[]>;
    let programDiagsP: Promise<readonly Diagnostic[]>;
    let globalDiagsP: Promise<readonly Diagnostic[]>;
    let syntacticP: Promise<readonly Diagnostic[]>;
    let bindP: Promise<readonly Diagnostic[]>;
    let semanticP: Promise<readonly Diagnostic[]>;
    {
      // Dispose the batch scope before awaiting so TS 7.1 flushes all 6 RPCs together.
      using _batch = api.batchContext();
      configP = program.getConfigFileParsingDiagnostics();
      programDiagsP = program.getProgramDiagnostics();
      globalDiagsP = program.getGlobalDiagnostics();
      syntacticP = program.getSyntacticDiagnostics();
      bindP = program.getBindDiagnostics();
      semanticP = program.getSemanticDiagnostics();
    }
    const [config, programDiags, globalDiags, syntactic, bind, semantic] = await Promise.all([
      configP,
      programDiagsP,
      globalDiagsP,
      syntacticP,
      bindP,
      semanticP,
    ]);
    return [...config, ...programDiags, ...globalDiags, ...syntactic, ...bind, ...semantic];
  }

  private isFatalClientError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    const msg = err.message.toLowerCase();
    return (
      msg.includes("closed") ||
      msg.includes("disposed") ||
      msg.includes("epipe") ||
      msg.includes("eof") ||
      msg.includes("connection")
    );
  }

  private ensureNotDisposed(): void {
    if (this.disposed) {
      throw new Error("TypeChecker has already been disposed.");
    }
  }
}
