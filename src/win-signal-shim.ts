const SHUTDOWN_MESSAGE = "__ts_gate_watch_shutdown__";

if (typeof process.send === "function") {
  // Never keep short-lived scripts alive solely because of the IPC channel.
  process.channel?.unref?.();

  let shutdownDispatched = false;

  // On Windows Ctrl+C, the console broadcasts SIGINT to the child directly.
  // Track it so the watcher's IPC shutdown message does not invoke both
  // SIGINT and SIGTERM handlers back-to-back.
  const markSignalReceived = (): void => {
    shutdownDispatched = true;
  };
  process.once("SIGINT", markSignalReceived);
  process.once("SIGTERM", markSignalReceived);

  const onMessage = (msg: unknown): void => {
    if (msg !== SHUTDOWN_MESSAGE) return;
    process.off("message", onMessage);
    process.off("SIGINT", markSignalReceived);
    process.off("SIGTERM", markSignalReceived);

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
