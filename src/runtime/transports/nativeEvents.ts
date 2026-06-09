import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { hasElectronBridge, isTauriRuntime } from "./nativeBackend";

export async function nativeListen<T>(
  event: string,
  handler: Parameters<typeof listen<T>>[1],
): Promise<UnlistenFn> {
  if (hasElectronBridge()) {
    return window.lensElectron!.on<T>(event, (payload) => {
      handler({ payload } as Parameters<typeof handler>[0]);
    });
  }
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<T>(event, handler);
}
