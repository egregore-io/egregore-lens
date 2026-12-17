import type { PluginContext } from "./plugin-api";
import { getRegistry } from "./modelRegistry";

// Poll only readiness, never media. Keep the endpoint chosen at the tap.
export async function voiceReady(
  backend: PluginContext["backend"],
  type: "speech-to-text" | "text-to-speech",
  signal: AbortSignal,
  onWarming: () => void,
) {
  const deadline = Date.now() + 15 * 60_000;
  const models = (await getRegistry(backend)).models.filter(entry => entry.type === type);
  const model = models.find(entry => entry.enabled);
  if (!model) {
    if (models.some(entry => entry.disabledReason === "api_key_unsupported")) {
      throw new Error(
        "Voice unavailable: configured model uses an API key (not yet supported) — choose a local or keyless model in Voice settings.",
      );
    }
    throw new Error(
      `Voice unavailable: no ${type} model is enabled — enable one in Voice settings.`,
    );
  }
  const route = { name: model.name, type, revision: model.revision };
  let delay = 1500;
  while (!signal.aborted && Date.now() < deadline) {
    const { warming } = await backend.invoke<{ warming: boolean }>("model_ready", route);
    if (signal.aborted) break;
    if (warming === false) return JSON.stringify(route);
    if (warming !== true) break;
    onWarming();
    await new Promise<void>(resolve => {
      const timer = setTimeout(done, delay);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    });
    delay = Math.min(delay * 2, 5000);
  }
  throw new Error(
    "Voice unavailable: local speech service did not become ready in time — check Voice settings or try again.",
  );
}
