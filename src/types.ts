export interface FormattedDiagnostic {
  /** Absolute or relative file path if associated with a file. */
  readonly file: string | undefined;
  /** 1-based line number, if available. */
  readonly line: number | undefined;
  /** 1-based column number, if available. */
  readonly column: number | undefined;
  /** TypeScript diagnostic code (e.g. 2322). */
  readonly code: number;
  /** Diagnostic category string: "error", "warning", "suggestion", or "message". */
  readonly category: "error" | "warning" | "suggestion" | "message";
  /** Diagnostic code prefix, typically "TS". */
  readonly source: string;
  /** Diagnostic message text. */
  readonly message: string;
}

export interface CheckResult {
  /** True when there are zero error-category diagnostics. */
  readonly ok: boolean;
  /** Structured, deduplicated diagnostics from the check. */
  readonly diagnostics: readonly FormattedDiagnostic[];
  /** Human-readable formatted diagnostics output (colored if TTY). */
  readonly formatted: string;
  /** Wall-clock duration of the check in milliseconds. */
  readonly durationMs: number;
}

export interface WatchBatch {
  /** Absolute file paths that changed during the debounce window. */
  readonly files: readonly string[];
  /** True if every changed file in this batch was the configured envFile. */
  readonly envOnly: boolean;
  /** True if tsconfig.json (or the configured project file) changed. */
  readonly tsconfigChanged: boolean;
}

export interface Logger {
  info(message: string): void;
  error(message: string): void;
  debug(message: string): void;
  raw(message: string): void;
}

export interface WatchOptions {
  /** Entry TypeScript file to execute with Node.js. */
  entry: string;
  /** TypeScript runtime (default: "node"). */
  runtime?: "node" | "tsx" | undefined;
  /** Path to tsconfig.json (default: "./tsconfig.json"). */
  project?: string | undefined;
  /** Optional path to an env file forwarded as `--env-file=<path>` and watched. */
  envFile?: string | undefined;
  /** Directories to watch recursively (defaults to entry directory). */
  watchDirs?: readonly string[] | undefined;
  /** Extra ignore globs or path segments. */
  ignore?: readonly string[] | undefined;
  /** Debounce window in milliseconds (default: 150). */
  delayMs?: number | undefined;
  /** Graceful SIGTERM wait before SIGKILL fallback in milliseconds (default: 10000). */
  killTimeoutMs?: number | undefined;
  /** Additional arguments passed through to the child Node.js process after `--`. */
  nodeArgs?: readonly string[] | undefined;
  /** Clear terminal before each check cycle (default: false). */
  clear?: boolean | undefined;
  /** Suppress informational status messages (default: false). */
  quiet?: boolean | undefined;
  /** Print verbose debug messages (default: false). */
  verbose?: boolean | undefined;
  /** Working directory (default: process.cwd()). */
  cwd?: string | undefined;
  /** Additional environment variables merged into the child process env. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Whether to force ANSI colors in diagnostics and default logger prefixes (defaults to stdout.isTTY). */
  color?: boolean | undefined;
  /** Install SIGINT/SIGTERM handlers on the current process (default: true). */
  handleSignals?: boolean | undefined;
  /** Custom logger (defaults to console-backed logger). */
  logger?: Logger | undefined;
  /** Optional hook called after each check cycle completes. */
  onCheck?: ((result: CheckResult, batch: WatchBatch | undefined) => void) | undefined;
  /** Optional hook called when the child process exits. */
  onChildExit?: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
}

export interface WatchHandle extends AsyncDisposable {
  /** Resolves once the initial check and startup attempt have completed. */
  readonly ready: Promise<void>;
  /** True while the watcher is active and has not been stopped. */
  readonly isRunning: boolean;
  /** True if the supervised child process is currently alive. */
  readonly isChildRunning: boolean;
  /** Result of the most recent type-check cycle, if any. */
  readonly lastCheckResult: CheckResult | undefined;
  /** Gracefully stops the child process, disposes the TS 7.1 client, and closes watchers. */
  stop(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface CheckOptions {
  /** Invalidate all cached files in the compiler snapshot. */
  invalidateAll?: boolean | undefined;
  /** Recreate the project snapshot with full invalidation (e.g. after tsconfig.json change). */
  reinitialize?: boolean | undefined;
}
