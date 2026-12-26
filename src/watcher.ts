import { existsSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { WatchBatch } from "./types.ts";

export interface ProjectWatcherOptions {
  /** Directories to watch recursively. */
  watchDirs: readonly string[];
  /** Absolute or relative path to tsconfig.json. */
  tsconfigPath: string;
  /** Optional path to an env file to watch explicitly. */
  envFile?: string | undefined;
  /** Extra ignore globs or path segments. */
  ignore?: readonly string[] | undefined;
  /** Debounce window in milliseconds (default: 150). */
  delayMs?: number | undefined;
  /** Base working directory (default: process.cwd()). */
  cwd?: string | undefined;
  /** Called with each debounced batch of changed files. */
  onChange: (batch: WatchBatch) => void;
  /** Optional error callback for watcher errors. */
  onError?: ((error: Error) => void) | undefined;
}

interface NormalizedPathInfo {
  readonly abs: string;
  readonly rel: string;
  readonly segments: readonly string[];
}

type IgnoreMatcher = (info: NormalizedPathInfo) => boolean;

const RELEVANT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
]);
const ALWAYS_IGNORED_SEGMENTS = new Set(["node_modules", ".git"]);
const TEMP_FILE_PATTERNS = [
  /\.sw[px]$/i,
  /\.swo$/i,
  /\.tmp$/i,
  /\.bak$/i,
  /~$/,
  /^\.#/,
  /^#.*#$/,
  /^4913$/,
  /\.crswap$/i,
  /\.part$/i,
];

function globToRegExp(pattern: string): RegExp {
  const cleaned = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let regex = "^";
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (ch === "*") {
      if (cleaned[i + 1] === "*") {
        if (cleaned[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i++;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex, process.platform === "win32" ? "i" : "");
}

function normalizeForCompare(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithinDir(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function findNearestExistingAncestor(targetPath: string): string | undefined {
  let current = path.resolve(targetPath);
  while (true) {
    if (existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function isTempFile(fileName: string): boolean {
  const base = path.basename(fileName);
  return TEMP_FILE_PATTERNS.some((re) => re.test(base));
}

function compileIgnoreMatchers(patterns: readonly string[]): IgnoreMatcher[] {
  const matchers: IgnoreMatcher[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (pattern.length === 0) continue;

    if (
      !pattern.includes("*") &&
      !pattern.includes("?") &&
      !pattern.includes("/") &&
      !pattern.includes("\\")
    ) {
      // Plain segment name (e.g. "dist", "coverage") matched against cwd-relative segments.
      const target = process.platform === "win32" ? pattern.toLowerCase() : pattern;
      matchers.push((info) =>
        info.segments.some(
          (part) => (process.platform === "win32" ? part.toLowerCase() : part) === target,
        ),
      );
    } else {
      const re = globToRegExp(pattern);
      matchers.push((info) => re.test(info.rel) || re.test(info.abs));
    }
  }
  return matchers;
}

/**
 * Debounced recursive filesystem watcher tailored for TypeScript projects.
 *
 * Uses `fs.watch({ recursive: true })` on deduplicated watched directories and
 * watches the parent directories of `tsconfig.json` and `--env-file` (when not
 * already covered) so atomic-rename saves are caught reliably across editors.
 */
export class ProjectWatcher {
  private readonly cwd: string;
  private readonly watchDirs: readonly string[];
  private readonly tsconfigPath: string;
  private readonly tsconfigKey: string;
  private readonly envFilePath: string | undefined;
  private readonly envFileKey: string | undefined;
  private readonly delayMs: number;
  private readonly ignoreMatchers: IgnoreMatcher[];
  private readonly onChange: (batch: WatchBatch) => void;
  private readonly onError: ((error: Error) => void) | undefined;

  private readonly watchers: FSWatcher[] = [];
  private readonly pendingFiles = new Map<string, string>();
  private debounceTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(options: ProjectWatcherOptions) {
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.watchDirs = options.watchDirs.map((dir) => path.resolve(this.cwd, dir));
    this.tsconfigPath = path.resolve(this.cwd, options.tsconfigPath);
    this.tsconfigKey = normalizeForCompare(this.tsconfigPath);
    this.envFilePath = options.envFile ? path.resolve(this.cwd, options.envFile) : undefined;
    this.envFileKey = this.envFilePath ? normalizeForCompare(this.envFilePath) : undefined;
    this.delayMs = options.delayMs ?? 150;
    this.ignoreMatchers = compileIgnoreMatchers(options.ignore ?? []);
    this.onChange = options.onChange;
    this.onError = options.onError;
  }

  /**
   * Starts watching all configured directories, `tsconfig.json`, and `--env-file`.
   */
  start(): void {
    if (this.closed) {
      throw new Error("ProjectWatcher has already been closed.");
    }
    if (this.watchers.length > 0) {
      return;
    }

    // Sort shortest first so parent dirs are attached before any nested subdirs.
    const sortedDirs = [...this.watchDirs].sort((a, b) => a.length - b.length);
    const recursiveRoots: string[] = [];

    for (const dir of sortedDirs) {
      if (!existsSync(dir)) {
        this.onError?.(new Error(`Watch directory does not exist: ${dir}`));
        const existingAncestor = findNearestExistingAncestor(dir);
        if (
          existingAncestor !== undefined &&
          !recursiveRoots.some((root) => isWithinDir(existingAncestor, root))
        ) {
          recursiveRoots.push(existingAncestor);
          this.attachWatcher(existingAncestor, true, (resolved) => this.handleEvent(resolved));
        }
        continue;
      }
      if (recursiveRoots.some((root) => isWithinDir(dir, root))) {
        continue;
      }
      recursiveRoots.push(dir);
      this.attachWatcher(dir, true, (resolved) => this.handleEvent(resolved));
    }

    // Watch tsconfig.json and --env-file via their parent directories to survive
    // atomic-rename saves, deduplicating dirs already covered by a watcher.
    const exactFileParents = new Map<
      string,
      { dir: string; recursive: boolean; keys: Set<string>; paths: Map<string, string> }
    >();
    const registerExactFile = (filePath: string, fileKey: string) => {
      const parentDir = path.dirname(filePath);
      if (recursiveRoots.some((root) => isWithinDir(filePath, root))) {
        return;
      }
      if (!existsSync(parentDir)) {
        this.onError?.(new Error(`Parent directory does not exist for watched file: ${filePath}`));
        const existingAncestor = findNearestExistingAncestor(parentDir);
        if (existingAncestor === undefined) return;
        const parentKey = normalizeForCompare(existingAncestor);
        let entry = exactFileParents.get(parentKey);
        if (entry === undefined) {
          entry = { dir: existingAncestor, recursive: true, keys: new Set(), paths: new Map() };
          exactFileParents.set(parentKey, entry);
        }
        entry.keys.add(fileKey);
        entry.paths.set(fileKey, filePath);
        return;
      }
      const parentKey = normalizeForCompare(parentDir);
      let entry = exactFileParents.get(parentKey);
      if (entry === undefined) {
        entry = { dir: parentDir, recursive: false, keys: new Set(), paths: new Map() };
        exactFileParents.set(parentKey, entry);
      }
      entry.keys.add(fileKey);
      entry.paths.set(fileKey, filePath);
    };

    registerExactFile(this.tsconfigPath, this.tsconfigKey);
    if (this.envFilePath !== undefined && this.envFileKey !== undefined) {
      registerExactFile(this.envFilePath, this.envFileKey);
    }

    for (const entry of exactFileParents.values()) {
      this.attachWatcher(entry.dir, entry.recursive, (resolved) => {
        const key = normalizeForCompare(resolved);
        const exact = entry.paths.get(key);
        if (exact !== undefined) {
          this.queueFile(exact);
        }
      });
    }
  }

  /**
   * Closes all active filesystem watchers and clears any pending debounce timer.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.pendingFiles.clear();
    for (const watcher of this.watchers) {
      try {
        watcher.removeAllListeners();
        watcher.close();
      } catch {
        // Ignore close errors during shutdown.
      }
    }
    this.watchers.length = 0;
  }

  private attachWatcher(
    dir: string,
    recursive: boolean,
    handler: (resolvedPath: string) => void,
  ): void {
    try {
      const watcher = watch(dir, { recursive }, (_eventType, filename) => {
        if (this.closed || filename == null || filename.length === 0) return;
        handler(path.resolve(dir, filename));
      });
      watcher.on("error", (err) => {
        if (!this.closed) {
          this.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      });
      this.watchers.push(watcher);
    } catch (err) {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private handleEvent(resolvedPath: string): void {
    const key = normalizeForCompare(resolvedPath);

    // Always allow exact tsconfig.json or envFile matches.
    if (key === this.tsconfigKey) {
      this.queueFile(this.tsconfigPath);
      return;
    }
    if (
      this.envFileKey !== undefined &&
      this.envFilePath !== undefined &&
      key === this.envFileKey
    ) {
      this.queueFile(this.envFilePath);
      return;
    }

    if (this.isIgnored(resolvedPath)) {
      return;
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    if (!RELEVANT_EXTENSIONS.has(ext)) {
      return;
    }

    this.queueFile(resolvedPath);
  }

  private isIgnored(fullPath: string): boolean {
    if (isTempFile(fullPath)) {
      return true;
    }

    const fullSegments = fullPath.split(/[\\/]/);
    for (const seg of fullSegments) {
      const normalized = process.platform === "win32" ? seg.toLowerCase() : seg;
      if (ALWAYS_IGNORED_SEGMENTS.has(normalized)) {
        return true;
      }
    }

    if (this.ignoreMatchers.length > 0) {
      const relNative = path.relative(this.cwd, fullPath);
      const outsideCwd =
        relNative === ".." ||
        relNative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relNative);
      const segments = outsideCwd ? [] : relNative === "" ? [] : relNative.split(/[\\/]/);
      const info: NormalizedPathInfo = {
        abs: fullPath.replace(/\\/g, "/"),
        rel: relNative.replace(/\\/g, "/"),
        segments,
      };
      for (const matcher of this.ignoreMatchers) {
        if (matcher(info)) {
          return true;
        }
      }
    }

    return false;
  }

  private queueFile(resolvedPath: string): void {
    const key = normalizeForCompare(resolvedPath);
    this.pendingFiles.set(key, resolvedPath);

    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.flush();
    }, this.delayMs);
  }

  private flush(): void {
    if (this.closed || this.pendingFiles.size === 0) return;

    const files = Array.from(this.pendingFiles.values());
    this.pendingFiles.clear();

    const tsconfigChanged = files.some((f) => normalizeForCompare(f) === this.tsconfigKey);
    const envOnly =
      this.envFileKey !== undefined &&
      files.every((f) => normalizeForCompare(f) === this.envFileKey);

    this.onChange({
      files,
      envOnly,
      tsconfigChanged,
    });
  }
}
