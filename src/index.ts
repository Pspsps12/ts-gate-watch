export { TypeChecker, type TypeCheckerOptions } from "./checker.ts";
export { startWatch } from "./runner.ts";
export { ChildSupervisor, type ChildSupervisorOptions } from "./supervisor.ts";
export type {
  CheckOptions,
  CheckResult,
  FormattedDiagnostic,
  Logger,
  WatchBatch,
  WatchHandle,
  WatchOptions,
} from "./types.ts";
export { ProjectWatcher, type ProjectWatcherOptions } from "./watcher.ts";
