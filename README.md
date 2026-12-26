# ts-gate-watch

Incremental, type-gated watch mode for Node.js 24+ and TypeScript 7.1+.

`ts-gate-watch` keeps a warm TypeScript compiler snapshot in memory, runs a structured type check after file changes, and starts or restarts the application only after the check passes. It eliminates the "broken type state" that can occur when a conventional watcher restarts immediately after every save.

## Features

- **Type-gated execution**: starts or restarts the child process only when zero error-category TypeScript diagnostics are present.
- **Incremental checking**: reuses a single warm TypeScript 7.1 `API`/`Snapshot` pair and invalidates only relevant files.
- **Native Node.js runtime**: executes erasable TypeScript with Node.js 24's built-in type stripping.
- **Optional `tsx` runtime**: supports transformation-dependent syntax and TypeScript module resolution.
- **Environment-file reloads**: forwards `--env-file` to Node.js and restarts on env-file changes.
- **Graceful process lifecycle**: stops children with `SIGTERM`, escalates to `SIGKILL`, and handles process groups on POSIX and Windows.
- **CLI and programmatic API**: use it as a command or embed it in Node.js applications and test tooling.
- **Library-first exports**: exposes the checker, watcher, and child supervisor for focused use cases.

## Requirements

| Dependency | Required version |
| --- | --- |
| Node.js | >=24.0.0 |
| TypeScript | >=7.1.0 |
| `tsx` | >=4.0.0, only with `--runtime tsx` |

## Installation

Install the package and TypeScript as development dependencies:

```bash
npm install --save-dev ts-gate-watch typescript
```

Install `tsx` only if you need a runtime that transforms TypeScript or resolves TypeScript module settings:

```bash
npm install --save-dev tsx
```

`tsx` is resolved from the application's working directory and is not a required runtime dependency.

## Quick Start

Create or update a `tsconfig.json`, then watch an entry file:

```bash
npx ts-gate-watch src/index.ts
```

The default project path is `./tsconfig.json`. On startup and after relevant file changes, `ts-gate-watch`:

1. Stops the currently running child process.
2. Updates or reinitializes the warm TypeScript snapshot.
3. Collects structured TypeScript diagnostics.
4. Starts or restarts the entry file only if the check has no errors.

When a type check fails, the child process remains stopped and the watcher continues listening for fixes.

## CLI Usage

```text
ts-gate-watch [options] <entry> [-- <node-args...>]
```

Example:

```bash
npx ts-gate-watch \
  --project tsconfig.json \
  --env-file .env \
  --runtime node \
  --watch src \
  --watch config \
  --ignore dist \
  --delay 150 \
  src/server.ts -- --port 3000
```

Arguments after `--` are passed to Node.js after the entry file.

### Options

| Option | Description | Default |
| --- | --- | --- |
| `-p, --project <path>` | Path to the TypeScript project configuration | `./tsconfig.json` |
| `--env-file <path>` | Forward `--env-file=<path>` to Node.js and watch for reloads | — |
| `--runtime <node\|tsx>` | Select the Node.js native runtime or `tsx` | `node` |
| `-w, --watch <dir>` | Directory to watch recursively; may be repeated | Entry file's directory |
| `-i, --ignore <pattern>` | Ignore a path segment or glob; may be repeated | — |
| `-d, --delay <ms>` | Debounce window for coalescing rapid saves | `150` |
| `--kill-timeout <ms>` | Wait before force-killing an unresponsive child | `10000` |
| `--clear` | Clear the terminal before each check cycle | `false` |
| `--quiet` | Suppress informational status messages | `false` |
| `--verbose` | Print debug messages | `false` |
| `-h, --help` | Print CLI help | — |
| `-v, --version` | Print the package version | — |

The default ignore set always excludes `node_modules`, `.git`, and temporary/swap files. Watched files are restricted to `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, and `.json`.

Plain ignore values are matched by path segment:

```bash
ts-gate-watch -i dist -i coverage src/index.ts
```

Glob values support `*`, `**`, and `?`:

```bash
ts-gate-watch -i "generated/**/*.ts" src/index.ts
```

## TypeScript Runtimes

### Node.js native runtime

Use the default runtime for erasable TypeScript syntax:

```bash
npx ts-gate-watch src/index.ts
```

Node.js 24 supports standard erasable syntax and direct `.ts` execution. It does not support every compiler feature or module-resolution transform.

### `tsx` runtime

Use `tsx` when the application requires features that Node.js type stripping cannot handle, such as:

- enums, parameter properties, or decorators
- extensionless relative imports
- `tsconfig.json` path aliases
- other syntax or resolution behavior provided by `tsx`

```bash
npx ts-gate-watch --runtime tsx src/index.ts
```

With an explicit `--project` path, `ts-gate-watch` also sets `TSX_TSCONFIG_PATH` for the child process. When upgrading to TypeScript 7.1, replace the removed `baseUrl` option with relative targets in `compilerOptions.paths`.

## Environment Files

`--env-file` forwards the file to Node.js and watches it separately:

```bash
npx ts-gate-watch --env-file .env src/server.ts
```

The entry process receives the environment file as:

```text
node --env-file=/absolute/path/to/.env ...
```

An env-only change restarts the child directly after the previous successful check. A project or source change runs a fresh type check before restart.

## Programmatic API

Import the package in a Node.js 24+ ES module:

```ts
import { startWatch } from "ts-gate-watch";

const handle = await startWatch({
  entry: "src/index.ts",
  runtime: "node",
  project: "tsconfig.json",
  envFile: ".env",
  watchDirs: ["src", "config"],
  ignore: ["dist", "coverage"],
  delayMs: 150,
  killTimeoutMs: 5_000,
  nodeArgs: ["--port", "3000"],
});

await handle.ready;
console.log(handle.lastCheckResult);

await handle.stop();
```

`WatchHandle` implements `AsyncDisposable`, so `await using` can own the complete lifecycle:

```ts
await using handle = await startWatch({
  entry: "src/index.ts",
  handleSignals: false,
});

await handle.ready;
```

Install Node.js 24 or a newer runtime that supports `await using` and return the scope normally from your host application.

### `startWatch(options)`

Returns `Promise<WatchHandle>` after initial setup. `handle.ready` resolves after the initial check and startup attempt complete.

| Option | Type | Description |
| --- | --- | --- |
| `entry` | `string` | Entry TypeScript file to execute |
| `runtime` | `"node" \| "tsx"` | Child runtime |
| `project` | `string` | TypeScript project path |
| `envFile` | `string` | Environment file to forward and watch |
| `watchDirs` | `readonly string[]` | Directories to watch recursively |
| `ignore` | `readonly string[]` | Path segments or glob patterns to ignore |
| `delayMs` | `number` | Debounce delay in milliseconds |
| `killTimeoutMs` | `number` | Grace period before force-kill |
| `nodeArgs` | `readonly string[]` | Arguments passed to Node.js after the entry |
| `clear` | `boolean` | Clear terminal output on check cycles |
| `quiet` | `boolean` | Suppress informational messages |
| `verbose` | `boolean` | Enable debug messages |
| `cwd` | `string` | Working directory; defaults to `process.cwd()` |
| `env` | `NodeJS.ProcessEnv` | Environment variables merged with `process.env` |
| `color` | `boolean` | Force or disable ANSI colors |
| `handleSignals` | `boolean` | Install process `SIGINT`/`SIGTERM` handlers |
| `logger` | `Logger` | Custom logger implementation |
| `onCheck` | `(result, batch) => void` | Check-cycle callback |
| `onChildExit` | `(code, signal) => void` | Child-exit callback |

### `WatchHandle`

| Member | Description |
| --- | --- |
| `ready` | Resolves after the initial check and startup attempt |
| `isRunning` | Whether the watcher is active |
| `isChildRunning` | Whether the supervised child is alive |
| `lastCheckResult` | The most recent `CheckResult` |
| `stop()` | Gracefully stops the child and disposes watcher resources |
| `[Symbol.asyncDispose]()` | Equivalent to `stop()` |

### Exported Classes and Types

```ts
import {
  startWatch,
  TypeChecker,
  ProjectWatcher,
  ChildSupervisor,
  type CheckOptions,
  type CheckResult,
  type ChildSupervisorOptions,
  type FormattedDiagnostic,
  type Logger,
  type ProjectWatcherOptions,
  type TypeCheckerOptions,
  type WatchBatch,
  type WatchHandle,
  type WatchOptions,
} from "ts-gate-watch";
```

The low-level exports are useful for custom orchestration:

- `TypeChecker` maintains a warm TypeScript 7.1 snapshot.
- `ProjectWatcher` provides debounced filesystem change batches.
- `ChildSupervisor` manages child process startup, shutdown, and escalation.

## Process Shutdown

For predictable restarts, applications should close network listeners and release resources on shutdown signals:

```ts
import http from "node:http";

const server = http.createServer((_request, response) => {
  response.end("ok");
});

server.listen(Number(process.env.PORT ?? 3000));

const shutdown = () => {
  server.close(() => process.exit(0));
};

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
```

### Platform behavior

- **POSIX:** the child is started in a detached process group. `SIGTERM` is sent to the group and is followed by `SIGKILL` after `killTimeoutMs`.
- **Windows:** the supervisor attaches an IPC channel and sends a shutdown message that invokes the child's `SIGTERM` or `SIGINT` handler. It escalates to `taskkill /pid <pid> /t /f` after `killTimeoutMs`.
- **Container/PID 1:** use an init process such as `tini` or Docker's `init: true` when forwarding signals in containers.
- **Docker-mounted volumes:** recursive filesystem watching may depend on the host and volume driver. If edits are not detected, run the watcher in the container or add a compatible mounted volume implementation.

## Graceful Shutdown Notes

The watcher itself handles `SIGINT` and `SIGTERM` from the terminal by default. Sending a second signal force-stops the active child and exits. Set `handleSignals: false` or use `--` in embedding contexts where the host application owns signal handling.

## Package Layout

The published package contains compiled ESM JavaScript and declarations in `dist/`. The source remains erasable TypeScript and is built from `src/index.ts`.

Node.js 24 rejects native type stripping for `.ts` files under `node_modules`, so `ts-gate-watch` does not require applications to execute package source directly. Published package entry points are emitted JavaScript.

## Development

```bash
npm run build
npm run typecheck
npm test
```

The test command builds the package before running the Node.js test suite.

Before publishing:

```bash
npm run prepublishOnly
```

## License

[MIT](./LICENSE)
