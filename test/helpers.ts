import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Logger } from "../src/types.ts";

export interface FixtureApp {
  readonly dir: string;
  readonly srcDir: string;
  readonly entryFile: string;
  readonly helperFile: string;
  readonly envFile: string;
  readonly tsconfigFile: string;
  readonly portFile: string;
  readonly cleanup: () => Promise<void>;
  writeHelper(source: string): void;
  writeEnv(contents: string): void;
  readPort(): number | undefined;
}

export interface WaitOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly label?: string;
  readonly diagnostics?: () => unknown;
}

export interface ProcessResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function createTempDir(prefix = "ts-gate-watch-test-"): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export async function cleanupWithRetry(dir: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      await new Promise<void>((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  throw new Error(`Could not remove fixture directory ${dir}`, { cause: lastError });
}

export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate a TCP port")));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

export async function waitFor<T>(
  predicate: () => T | false | undefined | Promise<T | false | undefined>,
  options: WaitOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const result = await predicate();
      if (result !== undefined && result !== false) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }

  let diagnostic: unknown;
  try {
    diagnostic = options.diagnostics?.();
  } catch (error) {
    diagnostic = `diagnostic callback failed: ${String(error)}`;
  }
  const details = [
    `Timed out waiting for ${options.label ?? "condition"} after ${timeoutMs}ms.`,
    diagnostic === undefined ? undefined : `Last observed state: ${JSON.stringify(diagnostic)}`,
    lastError === undefined ? undefined : `Last error: ${String(lastError)}`,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" ");
  throw new Error(details);
}

export function silentLogger(captured: string[] = []): Logger {
  return {
    info: (message) => captured.push(message),
    error: (message) => captured.push(message),
    debug: (message) => captured.push(message),
    raw: (message) => captured.push(message),
  };
}

export async function createFixtureApp(): Promise<FixtureApp> {
  const dir = createTempDir();
  const srcDir = path.join(dir, "src");
  mkdirSync(srcDir, { recursive: true });

  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));

  const tsconfigFile = path.join(dir, "tsconfig.json");
  writeFileSync(
    tsconfigFile,
    JSON.stringify(
      {
        compilerOptions: {
          target: "es2024",
          lib: ["es2024"],
          module: "nodenext",
          moduleResolution: "nodenext",
          strict: true,
          erasableSyntaxOnly: true,
          verbatimModuleSyntax: true,
          skipLibCheck: true,
          noEmit: true,
          allowImportingTsExtensions: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ),
  );

  writeFileSync(
    path.join(srcDir, "node-shim.d.ts"),
    `declare const process: {
  pid: number;
  argv: string[];
  env: Record<string, string | undefined>;
  on(event: string, listener: (...args: never[]) => void): void;
  exit(code?: number): never;
};
declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function writeFileSync(path: string, data: string): void;
}
declare module "node:http" {
  export interface IncomingMessage {}
  export interface ServerResponse {
    writeHead(status: number, headers?: Record<string, string>): void;
    end(body?: string): void;
  }
  export interface AddressInfo { port: number }
  export interface Server {
    listen(port: number, host?: string, callback?: () => void): void;
    close(callback?: () => void): void;
    address(): AddressInfo | string | null;
    on(event: string, listener: (error: { code?: string }) => void): void;
  }
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server;
  const http: { createServer: typeof createServer };
  export default http;
}
`,
  );

  const envFile = path.join(dir, ".env");
  const portFile = path.join(dir, "fixture.port");
  writeFileSync(envFile, "PORT=0\nGREETING=hello-v1\n");

  const helperFile = path.join(srcDir, "greeting.ts");
  writeFileSync(
    helperFile,
    `export function getGreeting(): string {
  return process.env.GREETING ?? "default";
}
`,
  );

  const entryFile = path.join(srcDir, "index.ts");
  writeFileSync(
    entryFile,
    `import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { getGreeting } from "./greeting.ts";

let port = Number(process.env.PORT ?? "0");
if (port === 0) {
  try {
    port = Number(readFileSync(${JSON.stringify(portFile)}, "utf8"));
  } catch {
    port = 0;
  }
}
const server = http.createServer((_req, res) => {
  const address = server.address();
  const listeningPort = address && typeof address === "object" ? address.port : 0;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    greeting: getGreeting(),
    pid: process.pid,
    args: process.argv.slice(2),
    port: listeningPort,
  }));
});
const markListening = () => {
  const address = server.address();
  if (address && typeof address === "object") {
    writeFileSync(${JSON.stringify(portFile)}, String(address.port));
  }
};
server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    server.listen(0, "127.0.0.1", markListening);
  } else {
    throw error;
  }
});
server.listen(port, "127.0.0.1", markListening);

const shutdown = () => {
  server.close(() => process.exit(42));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`,
  );

  return {
    dir,
    srcDir,
    entryFile,
    helperFile,
    envFile,
    tsconfigFile,
    portFile,
    cleanup: () => cleanupWithRetry(dir),
    writeHelper(source) {
      writeFileSync(helperFile, source);
    },
    writeEnv(contents) {
      writeFileSync(envFile, contents);
    },
    readPort() {
      if (!existsSync(portFile)) return undefined;
      const port = Number(readFileSync(portFile, "utf8"));
      return Number.isInteger(port) && port > 0 ? port : undefined;
    },
  };
}

export async function fetchJson<T>(url: string): Promise<T | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(500) });
    if (!response.ok) return undefined;
    return (await response.json()) as T;
  } catch {
    return undefined;
  }
}

export async function isPortClosed(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let settled = false;
    const done = (closed: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(closed);
    };
    socket.setTimeout(250, () => done(true));
    socket.once("connect", () => done(false));
    socket.once("error", () => done(true));
  });
}

export async function runProcess(
  executable: string,
  args: readonly string[],
  cwd?: string,
  timeoutMs = 10_000,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      ...(cwd === undefined ? {} : { cwd }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Process timed out after ${timeoutMs}ms: ${executable} ${args.join(" ")}`));
        return;
      }
      resolve({ code, signal, stdout, stderr });
    });
  });
}
