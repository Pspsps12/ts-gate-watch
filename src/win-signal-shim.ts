const SHUTDOWN_MESSAGE = "__ts_gate_watch_shutdown__";

if (typeof process.send === "function") {
  // Never keep short-lived scripts alive solely because of the IPC channel.
  process.channel?.unref?.();

  let shutdownDispatched = false;

  // On Windows, console signals can reach the child independently of the
  // watcher's IPC shutdown message. Track them so IPC shutdown does not invoke
  // the application's handlers twice.
  const markSignalReceived = (signal: "SIGINT" | "SIGTERM"): void => {
    shutdownDispatched = true;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);

    const appHasHandler =
      process.listenerCount("SIGINT") > 0 || process.listenerCount("SIGTERM") > 0;
    if (!appHasHandler) {
      process.exit(signal === "SIGINT" ? 130 : 143);
    }
  };
  const onSigint = (): void => {
    markSignalReceived("SIGINT");
  };
  const onSigterm = (): void => {
    markSignalReceived("SIGTERM");
  };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  const onMessage = (msg: unknown): void => {
    if (msg !== SHUTDOWN_MESSAGE) return;
    process.off("message", onMessage);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);

    const hasSigtermHandler = process.listenerCount("SIGTERM") > 0;
    const hasSigintHandler = process.listenerCount("SIGINT") > 0;

    if (shutdownDispatched) {
      if (!hasSigtermHandler && !hasSigintHandler) {
        process.exit(0);
      }
      return;
    }
    shutdownDispatched = true;

    if (process.listenerCount("SIGTERM") > 0) {
      process.emit("SIGTERM", "SIGTERM");
    } else if (process.listenerCount("SIGINT") > 0) {
      process.emit("SIGINT", "SIGINT");
    } else {
      process.exit(0);
    }
  };

  process.on("message", onMessage);
}
