import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { API } from "typescript/async";
import { TypeChecker } from "../src/checker.ts";
import { createFixtureApp, waitFor } from "./helpers.ts";

const timeout = { timeout: 60_000 };

function isChildProcess(value: unknown): value is ChildProcess {
  return (
    typeof value === "object" &&
    value !== null &&
    "pid" in value &&
    typeof value.pid === "number" &&
    "kill" in value &&
    typeof value.kill === "function"
  );
}

describe("TypeChecker", () => {
  it("checks clean projects and reports changed, created, and deleted files", timeout, async (t) => {
    const app = await createFixtureApp();
    const checker = new TypeChecker({ project: app.tsconfigFile, cwd: app.dir, color: false });
    t.after(async () => {
      await checker.dispose();
      await app.cleanup();
    });

    assert.equal((await checker.check()).ok, true);

    app.writeHelper(`export function getGreeting(): string {
  return 42;
}
`);
    const changed = await checker.check([app.helperFile]);
    assert.equal(changed.ok, false);
    assert.ok(changed.diagnostics.some((diagnostic) => diagnostic.code === 2322));

    const createdFile = path.join(app.srcDir, "created.ts");
    writeFileSync(createdFile, `export const invalid: number = "wrong";\n`);
    const created = await checker.check([createdFile]);
    assert.equal(created.ok, false);
    assert.ok(
      created.diagnostics.some((diagnostic) => diagnostic.file?.endsWith("created.ts")),
      JSON.stringify(created.diagnostics),
    );

    unlinkSync(createdFile);
    app.writeHelper(`export function getGreeting(): string {
  return "fixed";
}
`);
    const deleted = await checker.check([createdFile, app.helperFile]);
    assert.equal(deleted.ok, true);
  });

  it("reinitializes once after tsconfig changes", timeout, async (t) => {
    const app = await createFixtureApp();
    const checker = new TypeChecker({ project: app.tsconfigFile, cwd: app.dir, color: false });
    t.after(async () => {
      await checker.dispose();
      await app.cleanup();
    });

    assert.equal((await checker.check()).ok, true);
    const extraFile = path.join(app.srcDir, "excluded.ts");
    writeFileSync(extraFile, `export const invalid: number = "wrong";\n`);
    assert.equal((await checker.check([extraFile])).ok, false);

    const config = JSON.parse(readFileSync(app.tsconfigFile, "utf8")) as {
      compilerOptions: Record<string, unknown>;
      include: string[];
    };
    config.include = ["src/index.ts", "src/greeting.ts", "src/node-shim.d.ts"];
    writeFileSync(app.tsconfigFile, JSON.stringify(config, null, 2));

    const api: unknown = Reflect.get(checker, "api");
    assert.ok(api instanceof API);
    const createSnapshot = api.createSnapshot.bind(api);
    let createdSnapshots = 0;
    t.mock.method(api, "createSnapshot", (...args: Parameters<API["createSnapshot"]>) => {
      createdSnapshots++;
      return createSnapshot(...args);
    });
    const reinitialized = await checker.check([app.tsconfigFile], { reinitialize: true });
    assert.equal(createdSnapshots, 1);
    assert.equal(reinitialized.ok, true, reinitialized.formatted);
  });

  it("flattens structured diagnostic message chains", timeout, async (t) => {
    const app = await createFixtureApp();
    const checker = new TypeChecker({ project: app.tsconfigFile, cwd: app.dir, color: false });
    t.after(async () => {
      await checker.dispose();
      await app.cleanup();
    });

    app.writeHelper(
      `const actual = { nested: { count: "bad" } };
export const value: { nested: { count: number } } = actual;
`,
    );
    const result = await checker.check([app.helperFile]);
    assert.equal(result.ok, false);
    const diagnostic = result.diagnostics.find((item) => item.code === 2322);
    assert.ok(diagnostic);
    assert.match(diagnostic.message, /Type 'string' is not assignable to type 'number'/);
    assert.ok(diagnostic.message.includes("\n"), diagnostic.message);
  });

  it("serializes concurrent init and check operations", timeout, async (t) => {
    const app = await createFixtureApp();
    const checker = new TypeChecker({ project: app.tsconfigFile, cwd: app.dir, color: false });
    t.after(async () => {
      await checker.dispose();
      await app.cleanup();
    });

    const [firstInit, secondInit, firstCheck, secondCheck] = await Promise.all([
      checker.init(),
      checker.init(),
      checker.check(),
      checker.check(),
    ]);
    assert.equal(firstInit, undefined);
    assert.equal(secondInit, undefined);
    assert.equal(firstCheck.ok, true);
    assert.equal(secondCheck.ok, true);
  });

  it("makes disposal idempotent, supports await using, and rejects later work", timeout, async () => {
    const app = await createFixtureApp();
    try {
      {
        await using checker = new TypeChecker({
          project: app.tsconfigFile,
          cwd: app.dir,
          color: false,
        });
        assert.equal((await checker.check()).ok, true);
        await checker.dispose();
        await checker.dispose();
      }

      const disposed = new TypeChecker({ project: app.tsconfigFile, cwd: app.dir });
      assert.equal((await disposed.check()).ok, true);
      const api: unknown = Reflect.get(disposed, "api");
      assert.ok(api && typeof api === "object");
      const close = Reflect.get(api, "close");
      if (typeof close !== "function") throw new Error("Expected active compiler API close method");
      await Reflect.apply(close, api, []);
      await assert.doesNotReject(disposed.dispose());
      await assert.rejects(disposed.check(), /already been disposed/);
      await assert.rejects(disposed.init(), /already been disposed/);
      await assert.doesNotReject(disposed[Symbol.asyncDispose]());
    } finally {
      await app.cleanup();
    }
  });

  it("recovers after the Go compiler process is killed", timeout, async (t) => {
    const app = await createFixtureApp();
    const checker = new TypeChecker({ project: app.tsconfigFile, cwd: app.dir, color: false });
    t.after(async () => {
      await checker.dispose();
      await app.cleanup();
    });

    assert.equal((await checker.check()).ok, true);
    const api: unknown = Reflect.get(checker, "api");
    assert.ok(api && typeof api === "object");
    const client = Reflect.get(api, "client");
    assert.ok(client && typeof client === "object");
    const compilerProcess: unknown = Reflect.get(client, "process");
    assert.ok(isChildProcess(compilerProcess));
    assert.ok(compilerProcess.kill("SIGKILL"));
    await waitFor(
      () => compilerProcess.exitCode !== null || compilerProcess.signalCode !== null,
      {
        timeoutMs: 10_000,
        label: "Go compiler process exit",
        diagnostics: () => ({
          pid: compilerProcess.pid,
          exitCode: compilerProcess.exitCode,
          signalCode: compilerProcess.signalCode,
        }),
      },
    );

    await assert.rejects(checker.check());
    const recovered = await checker.check();
    assert.equal(recovered.ok, true, recovered.formatted);
  });
});
