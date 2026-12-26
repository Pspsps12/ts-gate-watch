import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { ProjectWatcher } from "../src/watcher.ts";
import type { WatchBatch } from "../src/types.ts";
import { cleanupWithRetry, createTempDir, waitFor } from "./helpers.ts";

const timeout = { timeout: 20_000 };

function onBatch(batches: WatchBatch[]) {
  return (batch: WatchBatch): void => {
    batches.push(batch);
  };
}

describe("ProjectWatcher", () => {
  it("watches relevant extensions and exact config/env files including atomic rename saves", timeout, async (t) => {
    const cwd = createTempDir();
    const src = path.join(cwd, "src");
    mkdirSync(src);
    const tsconfig = path.join(cwd, "tsconfig.json");
    const envFile = path.join(cwd, ".env");
    writeFileSync(tsconfig, "{}");
    writeFileSync(envFile, "VALUE=one");
    const batches: WatchBatch[] = [];
    const watcher = new ProjectWatcher({
      watchDirs: [src],
      tsconfigPath: tsconfig,
      envFile,
      cwd,
      delayMs: 30,
      onChange: onBatch(batches),
    });
    t.after(async () => {
      watcher.close();
      await cleanupWithRetry(cwd);
    });
    watcher.start();

    for (const file of ["a.ts", "b.mts", "c.cts", "d.tsx", "e.jsx", "f.js", "g.mjs", "h.cjs", "d.json", "skip.txt"]) {
      writeFileSync(path.join(src, file), "{}");
    }
    writeFileSync(path.join(cwd, "other.json"), "{}");
    writeFileSync(path.join(cwd, "other.env"), "VALUE=ignored");
    await waitFor(() => {
      const files = new Set(batches.flatMap((batch) => batch.files).map((file) => path.basename(file)));
      return files.size === 9 ? files : undefined;
    }, {
      label: "relevant extension batch",
      diagnostics: () => batches,
    });
    const firstFiles = batches.flatMap((batch) => batch.files).map((file) => path.basename(file));
    assert.deepEqual(
      new Set(firstFiles),
      new Set(["a.ts", "b.mts", "c.cts", "d.tsx", "e.jsx", "f.js", "g.mjs", "h.cjs", "d.json"]),
    );
    assert.ok(!firstFiles.includes("skip.txt"));

    const beforeConfig = batches.length;
    const temporaryConfig = `${tsconfig}.tmp`;
    writeFileSync(temporaryConfig, '{"compilerOptions":{"strict":false}}');
    renameSync(temporaryConfig, tsconfig);
    await waitFor(() => batches.length > beforeConfig && batches.slice(beforeConfig), {
      label: "atomic tsconfig save",
      diagnostics: () => batches,
    });
    assert.ok(batches.slice(beforeConfig).some((batch) => batch.tsconfigChanged));

    const beforeEnv = batches.length;
    const temporaryEnv = `${envFile}.tmp`;
    writeFileSync(temporaryEnv, "VALUE=two");
    renameSync(temporaryEnv, envFile);
    await waitFor(() => batches.length > beforeEnv && batches.slice(beforeEnv), {
      label: "atomic env save",
      diagnostics: () => batches,
    });
    assert.ok(batches.slice(beforeEnv).some((batch) => batch.envOnly));
  });

  it("ignores dependency, git, editor temp files and cwd-external plain segments", timeout, async (t) => {
    const root = createTempDir();
    const parent = path.join(root, "dist");
    const cwd = path.join(parent, "app");
    const src = path.join(cwd, "src");
    mkdirSync(src, { recursive: true });
    mkdirSync(path.join(src, "node_modules"), { recursive: true });
    const gitDir = path.join(src, process.platform === "win32" ? ".GIT" : ".git");
    mkdirSync(gitDir, { recursive: true });
    const batches: WatchBatch[] = [];
    const watcher = new ProjectWatcher({
      watchDirs: [src],
      tsconfigPath: path.join(cwd, "tsconfig.json"),
      cwd,
      ignore: ["dist"],
      delayMs: 30,
      onChange: onBatch(batches),
    });
    t.after(async () => {
      watcher.close();
      await cleanupWithRetry(root);
    });
    watcher.start();

    mkdirSync(path.join(src, "dist"));
    writeFileSync(path.join(src, "dist", "ignored.ts"), "x");
    writeFileSync(path.join(src, "node_modules", "ignored.ts"), "x");
    writeFileSync(path.join(gitDir, "ignored.ts"), "x");
    writeFileSync(path.join(src, "swap.ts.swp"), "x");
    writeFileSync(path.join(src, "editor.ts~"), "x");
    writeFileSync(path.join(src, "kept.ts"), "x");

    await waitFor(
      () => batches.flatMap((batch) => batch.files).some((file) => path.basename(file) === "kept.ts"),
      { label: "cwd-relative segment ignore check", diagnostics: () => batches },
    );
    const files = batches.flatMap((batch) => batch.files);
    assert.deepEqual(files.map((file) => path.basename(file)), ["kept.ts"]);
  });

  it("matches **/ globs at zero and multiple directory levels and strips leading ./", timeout, async (t) => {
    const cwd = createTempDir();
    const src = path.join(cwd, "src");
    mkdirSync(path.join(src, "deep", "nested"), { recursive: true });
    mkdirSync(path.join(src, "generated"), { recursive: true });
    const batches: WatchBatch[] = [];
    const watcher = new ProjectWatcher({
      watchDirs: [src],
      tsconfigPath: path.join(cwd, "tsconfig.json"),
      cwd,
      ignore: ["**/*.test.ts", "./src/generated/**"],
      delayMs: 25,
      onChange: onBatch(batches),
    });
    t.after(async () => {
      watcher.close();
      await cleanupWithRetry(cwd);
    });
    watcher.start();

    writeFileSync(path.join(src, "direct.test.ts"), "x");
    writeFileSync(path.join(src, "deep", "nested", "deep.test.ts"), "x");
    writeFileSync(path.join(src, "generated", "ignored.ts"), "x");
    writeFileSync(path.join(src, "deep", "keep.ts"), "x");
    await waitFor(
      () => batches.flatMap((batch) => batch.files).some((file) => path.basename(file) === "keep.ts"),
      { label: "glob-filtered batch", diagnostics: () => batches },
    );
    const files = batches.flatMap((batch) => batch.files);
    assert.deepEqual(files.map((file) => path.basename(file)), ["keep.ts"]);
  });

  it("deduplicates nested watch roots and reports missing directories", timeout, async (t) => {
    const cwd = createTempDir();
    const parent = path.join(cwd, "src");
    const nested = path.join(parent, "nested");
    mkdirSync(nested, { recursive: true });
    const errors: Error[] = [];
    const batches: WatchBatch[] = [];
    const watcher = new ProjectWatcher({
      watchDirs: [nested, parent, parent],
      tsconfigPath: path.join(cwd, "tsconfig.json"),
      cwd,
      delayMs: 20,
      onChange: onBatch(batches),
      onError: (error) => errors.push(error),
    });
    t.after(async () => {
      watcher.close();
      await cleanupWithRetry(cwd);
    });
    watcher.start();
    const watcherInstances: unknown = Reflect.get(watcher, "watchers");
    assert.ok(Array.isArray(watcherInstances));
    assert.equal(watcherInstances.length, 2, "one recursive root plus one shared exact-file parent");
    writeFileSync(path.join(nested, "once.ts"), "x");
    await waitFor(() => batches.length > 0, {
      label: "nested watcher event",
      diagnostics: () => ({ batches, errors }),
    });
    assert.equal(batches.flatMap((batch) => batch.files).filter((file) => file.endsWith("once.ts")).length, 1);

    const missingWatcher = new ProjectWatcher({
      watchDirs: [path.join(cwd, "missing")],
      tsconfigPath: path.join(cwd, "tsconfig.json"),
      cwd,
      onChange: () => {},
      onError: (error) => errors.push(error),
    });
    t.after(() => missingWatcher.close());
    missingWatcher.start();
    assert.ok(errors.some((error) => error.message.includes("does not exist")));
  });

  it("starts watching a missing directory after it is created", timeout, async (t) => {
    const cwd = createTempDir();
    mkdirSync(path.join(cwd, "src"));
    const missing = path.join(cwd, "src", "created-later");
    const batches: WatchBatch[] = [];
    const watcher = new ProjectWatcher({
      watchDirs: [missing],
      tsconfigPath: path.join(cwd, "tsconfig.json"),
      cwd,
      delayMs: 30,
      onChange: onBatch(batches),
    });
    t.after(async () => {
      watcher.close();
      await cleanupWithRetry(cwd);
    });

    watcher.start();
    mkdirSync(missing);
    writeFileSync(path.join(missing, "created.ts"), "export const value = 1;");

    await waitFor(
      () => batches.flatMap((batch) => batch.files).some((file) => file === path.join(missing, "created.ts")),
      { label: "missing watch directory creation", timeoutMs: 5_000, diagnostics: () => batches },
    );
  });

  it("coalesces bursts and close clears pending timers and listeners", timeout, async (t) => {
    const cwd = createTempDir();
    const src = path.join(cwd, "src");
    mkdirSync(src);
    const batches: WatchBatch[] = [];
    const watcher = new ProjectWatcher({
      watchDirs: [src],
      tsconfigPath: path.join(cwd, "tsconfig.json"),
      cwd,
      delayMs: 100,
      onChange: onBatch(batches),
    });
    t.after(async () => {
      watcher.close();
      await cleanupWithRetry(cwd);
    });
    watcher.start();
    writeFileSync(path.join(src, "a.ts"), "a");
    writeFileSync(path.join(src, "b.ts"), "b");
    writeFileSync(path.join(src, "c.ts"), "c");
    await waitFor(() => batches.length === 1 && batches[0], {
      label: "debounced burst",
      diagnostics: () => batches,
    });
    assert.equal(batches.length, 1);
    assert.equal(batches[0]?.files.length, 3);

    const activeWatchers: unknown = Reflect.get(watcher, "watchers");
    assert.ok(Array.isArray(activeWatchers));
    writeFileSync(path.join(src, "pending.ts"), "pending");
    await waitFor(() => {
      const pending: unknown = Reflect.get(watcher, "pendingFiles");
      return pending instanceof Map && pending.size > 0;
    }, { label: "pending debounce event" });
    watcher.close();
    assert.equal(batches.length, 1);
    assert.equal(Reflect.get(watcher, "debounceTimer"), undefined);
    assert.equal(Reflect.get(watcher, "watchers").length, 0);
    for (const activeWatcher of activeWatchers) {
      assert.ok(activeWatcher && typeof activeWatcher === "object");
      assert.equal(Reflect.get(activeWatcher, "listenerCount") instanceof Function, true);
      assert.equal(Reflect.apply(Reflect.get(activeWatcher, "listenerCount"), activeWatcher, ["change"]), 0);
      assert.equal(Reflect.apply(Reflect.get(activeWatcher, "listenerCount"), activeWatcher, ["error"]), 0);
    }
  });
});
