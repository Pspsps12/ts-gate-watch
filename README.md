# ts-gate-watch

Incremental, **type-gated** watch CLI for **Node.js 24+** TypeScript execution, powered by **TypeScript 7.1+**. The default native Node.js runtime has zero runtime dependencies; an optional `tsx` runtime is available for syntax and module resolution that Node's type-stripping does not support.

## Why `ts-gate-watch`?

| Tool | Incremental TS 7.1 API | Type-gated restart | Zero runtime deps | Runs raw `.ts` on Node 24 |
| --- | :---: | :---: | :---: | :---: |
| `node --watch` | No | No (runs broken types) | Yes | Yes |
| `nodemon` | No | No | No | Via wrapper |
| `tsc-watch` | No (emits JS, spawns `tsc`) | Yes | No | No (runs emitted JS) |
| **`ts-gate-watch`** (Node runtime) | **Yes** (`typescript/async`) | **Yes** | **Yes** | **Yes** |
| **`ts-gate-watch --runtime tsx`** | **Yes** (`typescript/async`) | **Yes** | Optional `tsx` | Yes |

Instead of running code with type errors or spawning a cold `tsc` process on every save, `ts-gate-watch` keeps a **single warm TypeScript 7.1 compiler client and incremental snapshot** open in memory. On every edit:

1. Stops the currently running Node.js child process (graceful `SIGTERM` → waits for `'exit'` → `SIGKILL` fallback).
2. Updates the warm TS 7.1 snapshot incrementally with only the changed/deleted files.
3. Reads structured diagnostics directly from the compiler API (never regex-parsing stdout/stderr).
4. Starts your `.ts` entry file only if there are zero type errors.

## Requirements

- **Node.js** `>=24.0.0` (native ESM + built-in type-stripping)
- **TypeScript** `>=7.1.0` (installed as a `peerDependency` in your project)
- **Optional:** `tsx` `>=4.0.0` when using `--runtime tsx`

## Installation

```bash
npm install --save-dev ts-gate-watch typescript@^7.1.2
```

For non-erasable TypeScript syntax (such as `enum`, parameter properties, and decorators), extensionless relative imports, or `tsconfig.json` `paths`, install `tsx`:

```bash
npm install --save-dev tsx
```

## CLI Usage

```bash
npx ts-gate-watch src/index.ts
```

With options and passthrough arguments to your Node.js process:

```bash
npx ts-gate-watch \
  -p tsconfig.json \
  --env-file .env \
  -w src \
  -w config \
  -i dist \
  -d 150 \
  src/server.ts -- --port 3000
```

### Flags

| Flag | Description | Default |
| --- | --- | --- |
| `-p, --project <path>` | Path to `tsconfig.json` | `./tsconfig.json` |
| `--env-file <path>` | Forward `--env-file=<path>` to Node and watch it for reloads | — |
| `--runtime <node\|tsx>` | Use Node's native type-stripping or the optional `tsx` loader | `node` |
| `-w, --watch <dir>` | Directory to watch recursively (repeatable) | Directory of `<entry>` |
| `-i, --ignore <pattern>` | Extra ignore glob or path segment (repeatable) | Always ignores `node_modules`, `.git`, temp/swap files |
| `-d, --delay <ms>` | Debounce window for coalescing rapid saves | `150` |
| `--kill-timeout <ms>` | Graceful `SIGTERM` wait before `SIGKILL` fallback | `5000` |
| `--clear` | Clear terminal before each check cycle | `false` |
| `--quiet` | Suppress informational status messages | `false` |
| `--verbose` | Print debug logging | `false` |
| `-h, --help` | Print help message | — |
| `-v, --version` | Print package version | — |

The default logger colors its `[ts-gate-watch]` prefix by message level when output is a TTY. The programmatic `color` option can force or disable this styling along with diagnostic colors.

Use the default `node` runtime for erasable TypeScript syntax supported natively by Node.js 24+. Select `--runtime tsx` for TypeScript features that require transformation or tsconfig-aware resolution. `tsx` is resolved from the application's working directory and is never a required runtime dependency. When an explicit `-p, --project` is provided, that path is also passed to the child as `TSX_TSCONFIG_PATH` so `tsx` uses the same project configuration. With TypeScript 7.1, `baseUrl` has been removed; use relative targets in `compilerOptions.paths`.

## Programmatic API

```ts
import { startWatch } from "ts-gate-watch";

const handle = await startWatch({
  entry: "src/index.ts",
  runtime: "node",
  project: "tsconfig.json",
  envFile: ".env",
  delayMs: 150,
  killTimeoutMs: 5000,
});

await handle.ready;
// Later:
await handle.stop();
```

Exports:
- `startWatch(options)` → `Promise<WatchHandle>` (supports `await using` via `AsyncDisposable`)
- `TypeChecker` (warm `typescript/async` snapshot wrapper)
- `ProjectWatcher` (debounced recursive watcher)
- `ChildSupervisor` (child process lifecycle manager)
- Types: `WatchOptions`, `WatchHandle`, `CheckOptions`, `CheckResult`, `FormattedDiagnostic`, `WatchBatch`, `Logger`, `TypeCheckerOptions`, `ChildSupervisorOptions`, `ProjectWatcherOptions`

## Graceful `SIGTERM` Handler (Recommended)

To avoid `EADDRINUSE` during restarts, handle `SIGTERM` and close your server cleanly:

```ts
import http from "node:http";

const server = http.createServer((_req, res) => {
  res.end("ok");
});

server.listen(Number(process.env.PORT ?? 3000));

const shutdown = () => {
  server.close(() => process.exit(0));
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
```

## Node.js 24 `node_modules` Compatibility

Node.js 24 intentionally refuses to type-strip `.ts` files inside `node_modules/` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). Therefore, `ts-gate-watch` is authored in erasable ESM TypeScript under `src/`, and compiled with `tsc -p tsconfig.build.json` (`rewriteRelativeImportExtensions: true`) into `dist/*.js` + `dist/*.d.ts` for publishing. Your *own* application continues to run raw `.ts` files directly with zero emit.

## Windows & Docker Caveats

- **Windows:** On Windows, `child.kill('SIGTERM')` calls `TerminateProcess` directly without firing Node signal handlers. To make graceful restarts work out of the box with zero app changes, `ts-gate-watch` attaches an IPC channel with a lightweight `--import` shim on Windows and emits `SIGTERM` (or `SIGINT` if only `SIGINT` is registered) inside your child process on every restart, escalating to `taskkill /pid <pid> /t /f` after `--kill-timeout`. Note that terminating the *watcher itself* externally via `SIGTERM` on Windows still skips its own signal handler.
- **Docker / Linux:** Ensure your container runs with `init: true` (or `tini`) if forwarding signals from PID 1. On mounted host volumes (macOS/Windows → Linux Docker), `fs.watch({ recursive: true })` may miss events depending on the filesystem driver.

## Development

```bash
npm run build
npm run typecheck
npm test
```

## License

MIT
