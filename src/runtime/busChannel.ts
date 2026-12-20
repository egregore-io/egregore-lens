import { BUS_CHANNEL_PREFIX } from "@/lib/protocol";
import { reportRendererFailure } from "@/lib/rendererLog";
import { invokeBackend } from "./transports/nativeBackend";
import { nativeListen } from "./transports/nativeEvents";
import type {
  RuntimeBusChannelOptions,
  RuntimeBusChannelSubscription,
  RuntimeBusFrame,
} from "./types/bus";

const openBusChannels = new Set<string>();
let installedBusRestartFn: unknown = null;
let uninstallBusRestartListener: (() => void) | null = null;

function installBusBridgeRestartRecovery(): void {
  const page = (globalThis as { window?: Window }).window;
  const register = page?.lensElectron?.onBridgeRestarted;
  if (typeof register !== "function") return;
  if (installedBusRestartFn === register) return;
  uninstallBusRestartListener?.();
  installedBusRestartFn = register;
  uninstallBusRestartListener = register(() => {
    for (const channelId of [...openBusChannels]) {
      void subscribeRuntimeBusChannel(channelId);
    }
  });
}

export async function openRuntimeBusChannel(
  handler: (frame: RuntimeBusFrame) => void,
  options: RuntimeBusChannelOptions = {},
): Promise<RuntimeBusChannelSubscription> {
  const channelId = (options.createChannelId ?? createRuntimeBusChannelId)();
  const channelName = `${BUS_CHANNEL_PREFIX}${channelId}`;
  let unlisten: (() => void) | undefined;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    openBusChannels.delete(channelId);
    options.signal?.removeEventListener("abort", close);
    unlisten?.();
    void unsubscribeRuntimeBusChannel(channelId);
  };

  if (options.signal?.aborted) {
    close();
    return { channelId, channelName, close };
  }

  options.signal?.addEventListener("abort", close, { once: true });

  unlisten = await nativeListen<RuntimeBusFrame>(channelName, ({ payload }) => {
    if (closed || !isRuntimeBusFrame(payload)) return;
    handler(payload);
  });

  if (closed) {
    unlisten();
    return { channelId, channelName, close };
  }

  openBusChannels.add(channelId);
  installBusBridgeRestartRecovery();
  void subscribeRuntimeBusChannel(channelId);
  return { channelId, channelName, close };
}

export function createRuntimeBusChannelId(): string {
  // App-code randomness is fine here (this is not a deterministic workflow script).
  return `c-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

function isRuntimeBusFrame(value: unknown): value is RuntimeBusFrame {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as RuntimeBusFrame).kind === "string"
  );
}

async function subscribeRuntimeBusChannel(channelId: string): Promise<void> {
  try {
    await invokeBackend("bus.subscribe", { channel_id: channelId });
    if (!openBusChannels.has(channelId)) {
      void unsubscribeRuntimeBusChannel(channelId);
    }
  } catch (error) {
    // Backend-less renderers (tests/previews) do not expose the app bus endpoint.
    reportRendererFailure(
      "runtime.lane.subscribe_failed",
      "lens.runtime.bus",
      `bus channel subscribe failed (${channelId})`,
      { level: "error", error, details: { channelId } },
    );
  }
}

async function unsubscribeRuntimeBusChannel(channelId: string): Promise<void> {
  try {
    await invokeBackend("bus.unsubscribe", { channel_id: channelId });
  } catch {
    // Backend-less renderers (tests/previews) do not expose the app bus endpoint.
  }
}
