import type {
  PluginActivity, PluginDisposer, PluginLifecycle, PluginLifetime, PluginStopReason,
} from "../plugin";

export interface PreparedLifetime {
  activity(): PluginActivity;
  stop(reason: PluginStopReason): Promise<void>;
}

/** A single candidate. A late notification can never affect its successor. */
export async function prepareLifetime(
  lifecycle: PluginLifecycle,
  signal: AbortSignal,
  changed: () => void,
  timeoutMs = 15000,
): Promise<PreparedLifetime> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const reports = new Map<string, PluginActivity>();
  const disposers: PluginDisposer[] = [];
  const lifetime: PluginLifetime = {
    signal: controller.signal,
    onDispose(dispose) {
      if (controller.signal.aborted) {
        void Promise.resolve().then(dispose).catch(error => console.error("Late plugin disposal failed", error));
        return;
      }
      disposers.push(dispose);
    },
    reportActivity(key, value) {
      if (controller.signal.aborted) return;
      if (value === null) reports.delete(key);
      else reports.set(key, { busy: value.busy, unsaved: value.unsaved });
      changed();
    },
  };
  function activity() {
    let busy = false;
    let unsaved = false;
    for (const value of reports.values()) {
      busy ||= value.busy;
      unsaved ||= value.unsaved;
    }
    return { busy, unsaved };
  }
  let closing: Promise<void> | undefined;
  function stop(reason: PluginStopReason) {
    return closing ??= Promise.resolve().then(async () => {
      controller.abort();
      const failures = [];
      for (const dispose of [() => lifecycle.stop(reason), ...disposers.reverse()]) {
        try { await dispose(); }
        catch (error) { failures.push(error); }
      }
      reports.clear();
      if (failures.length) throw new AggregateError(failures, "Plugin cleanup failed");
    });
  }
  const timeout = setTimeout(() => controller.abort(new Error("Plugin readiness timed out")), timeoutMs);
  const cancel = () => controller.abort(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  const cancelled = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  try {
    await Promise.race([lifecycle.start(lifetime), cancelled]);
    controller.signal.throwIfAborted();
    const health = await Promise.race([lifecycle.health(controller.signal), cancelled]);
    controller.signal.throwIfAborted();
    if (!health.ready) throw new Error(health.reason);
    return { activity, stop };
  } catch (error) {
    await stop("rollback");
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
  }
}
