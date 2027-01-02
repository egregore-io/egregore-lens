import type { ManagedPlugin, PluginFactory, PluginLibraries } from "../plugin";
import { prepareLifetime } from "./managedLifetime";

/** Internal renderer boundary. Only a verified host response may supply entry bytes.
 * The module is trusted renderer code. This step does not publish registrations. */
export async function prepareReviewedUI(
  verifiedEntry: string,
  libraries: PluginLibraries,
  signal: AbortSignal,
  changed: () => void,
) {
  signal.throwIfAborted();
  const url = URL.createObjectURL(new Blob([verifiedEntry], {type:"text/javascript"}));
  let plugin: ManagedPlugin;
  try {
    const module: { default: PluginFactory } = await import(/* @vite-ignore */ url);
    signal.throwIfAborted();
    if (typeof module.default !== "function") throw new Error("Missing plugin factory");
    plugin = module.default(libraries);
    const lifecycle = plugin?.lifecycle;
    if (typeof plugin?.activate !== "function" || typeof lifecycle?.start !== "function" ||
        typeof lifecycle?.health !== "function" || typeof lifecycle?.stop !== "function")
      throw new Error("Missing plugin lifecycle methods");
  } finally {
    URL.revokeObjectURL(url);
  }
  const handle = await prepareLifetime(plugin.lifecycle, signal, changed);
  if (signal.aborted) {
    await handle.stop("rollback");
    signal.throwIfAborted();
  }
  return { plugin, ...handle };
}
