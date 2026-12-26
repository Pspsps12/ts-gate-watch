#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { startWatch } from "./runner.ts";

function getVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function getHelpText(): string {
  return `ts-gate-watch - Incremental, type-gated watch mode for Node.js 24+ & TypeScript 7.1+

Usage:
  ts-gate-watch [options] <entry> [-- <node-args...>]

Options:
  -p, --project <path>        Path to tsconfig.json (default: "./tsconfig.json")
      --env-file <path>       Optional env file forwarded to Node and watched
      --runtime <node|tsx>    TypeScript runtime (default: "node"; tsx is optional)
  -w, --watch <dir>           Directory to watch recursively (repeatable; defaults to entry dir)
  -i, --ignore <pattern>      Ignore glob or path segment (repeatable)
  -d, --delay <ms>            Debounce window in ms (default: 150)
      --kill-timeout <ms>     Graceful SIGTERM wait before SIGKILL in ms (default: 10000)
      --clear                 Clear terminal before each check cycle
      --quiet                 Suppress informational status messages
      --verbose               Print debug messages
  -h, --help                  Show this help message
  -v, --version               Show version number

Examples:
  ts-gate-watch src/index.ts
  ts-gate-watch -p tsconfig.json --env-file .env -w src -w config src/server.ts -- --port 3000
  ts-gate-watch --runtime tsx src/server.ts
`;
}

function splitPassthrough(argv: readonly string[]): {
  cliArgs: string[];
  nodeArgs: string[];
} {
  const dashDashIndex = argv.indexOf("--");
  if (dashDashIndex === -1) {
    return { cliArgs: [...argv], nodeArgs: [] };
  }
  return {
    cliArgs: argv.slice(0, dashDashIndex),
    nodeArgs: argv.slice(dashDashIndex + 1),
  };
}

function parseNonNegativeInt(value: string, flagName: string): number {
  const trimmed = value.trim();
  if (trimmed.length === 0 || !/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid value for ${flagName}: "${value}". Expected a non-negative integer.`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Invalid value for ${flagName}: "${value}". Integer out of safe range.`);
  }
  return num;
}

function validateRequiredPath(value: string, flagName: string): string {
  if (value.trim().length === 0) {
    throw new Error(`Invalid value for ${flagName}: path must not be empty.`);
  }
  return value;
}

async function main(): Promise<void> {
  const { cliArgs, nodeArgs } = splitPassthrough(process.argv.slice(2));

  for (let i = 0; i < cliArgs.length; i++) {
    const arg = cliArgs[i];
    if (arg === "--project" || arg === "-p" || arg === "--env-file" ||
        arg === "--watch" || arg === "-w" || arg === "--ignore" || arg === "-i") {
      const value = cliArgs[i + 1];
      if (value === undefined || value.trim().length === 0) {
        throw new Error(`Invalid value for ${arg}: path or pattern must not be empty.`);
      }
    }
  }

  const { values, positionals } = parseArgs({
    args: cliArgs,
    allowPositionals: true,
    strict: true,
    options: {
      project: { type: "string", short: "p" },
      "env-file": { type: "string" },
      runtime: { type: "string", default: "node" },
      watch: { type: "string", short: "w", multiple: true },
      ignore: { type: "string", short: "i", multiple: true },
      delay: { type: "string", short: "d" },
      "kill-timeout": { type: "string" },
      clear: { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });

  if (values.help) {
    console.log(getHelpText());
    return;
  }

  if (values.version) {
    console.log(getVersion());
    return;
  }

  const entry = positionals[0];
  if (entry === undefined) {
    console.error("Error: Missing required <entry> file argument.\n");
    console.error(getHelpText());
    process.exitCode = 1;
    return;
  }

  if (positionals.length > 1) {
    throw new Error(
      `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}. Pass arguments for your app after "--".`,
    );
  }

  if (values.quiet && values.verbose) {
    throw new Error("Cannot use --quiet and --verbose together.");
  }

  if (values.runtime !== "node" && values.runtime !== "tsx") {
    throw new Error(
      `Invalid value for --runtime: "${values.runtime}". Expected "node" or "tsx".`,
    );
  }

  const project =
    values.project !== undefined
      ? validateRequiredPath(values.project, "--project")
      : undefined;
  const envFile =
    values["env-file"] !== undefined
      ? validateRequiredPath(values["env-file"], "--env-file")
      : undefined;
  const watchDirs =
    values.watch !== undefined
      ? values.watch.map((dir) => validateRequiredPath(dir, "--watch"))
      : undefined;
  const ignore =
    values.ignore !== undefined
      ? values.ignore.map((pattern) => validateRequiredPath(pattern, "--ignore"))
      : undefined;

  const delayMs =
    values.delay !== undefined ? parseNonNegativeInt(values.delay, "--delay") : undefined;
  const killTimeoutMs =
    values["kill-timeout"] !== undefined
      ? parseNonNegativeInt(values["kill-timeout"], "--kill-timeout")
      : undefined;

  await startWatch({
    entry,
    runtime: values.runtime,
    project,
    envFile,
    watchDirs,
    ignore,
    delayMs,
    killTimeoutMs,
    nodeArgs,
    clear: values.clear,
    quiet: values.quiet,
    verbose: values.verbose,
    handleSignals: true,
  });
}

main().catch((err) => {
  console.error(`[ts-gate-watch] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
