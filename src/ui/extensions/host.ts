import "@/stores/extensions/extensionPaneContributions";
export {
  getActiveProfile,
  getMessages,
  hasBackendBridge,
  listProjects,
  onTurnComplete,
  saveAgent,
  saveProfileBundle,
  sendMessage,
  startAgentTestRun,
  type ProjectMeta,
  type RestoredMessage,
  type TurnCompletePayload,
} from "@/stores/extensions/extensionRuntime";
export {
  registerBundledExtension,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
export type {
  ExtensionAssistantMessage,
  ExtensionCapabilityRegistry,
  ExtensionChipContribution,
  ExtensionChipRegistry,
  ExtensionChipRenderProps,
  ExtensionCommandContext,
  ExtensionCommandContribution,
  ExtensionCommandRegistry,
  ExtensionDockItemContribution,
  ExtensionDockItemRegistry,
  ExtensionDockItemRenderProps,
  ExtensionHeaderControlsProps,
  ExtensionHost,
  ExtensionInstaller,
  ExtensionMeta,
  ExtensionModalContribution,
  ExtensionModalRegistry,
  ExtensionModalRenderProps,
  ExtensionPorts,
  ExtensionRailContribution,
  ExtensionRailProject,
  ExtensionRailRegistry,
  ExtensionRailRenderProps,
  ExtensionSource,
  ExtensionStatus,
  ExtensionSurfaceContribution,
  ExtensionSurfaceRegistry,
  ExtensionSurfaceRenderProps,
  ExtensionToastContribution,
  ExtensionToastRegistry,
  ExtensionViewContribution,
  ExtensionViewRegistry,
  RegisteredExtension,
} from "@/ports";

const EXTENSION_STORAGE_PREFIX = "lens:extension";

export type ExtensionStorage = ReturnType<typeof createExtensionStorage>;

export function createExtensionStorage(namespace: string) {
  const storageKey = (key: string) =>
    `${EXTENSION_STORAGE_PREFIX}:${namespace}:${key}`;
  const eventName = (key: string) => `${storageKey(key)}:changed`;

  return {
    readJson<T>(key: string, fallback: T): T {
      if (typeof window === "undefined") return fallback;
      try {
        const raw = window.localStorage.getItem(storageKey(key));
        if (!raw) return fallback;
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    },
    readText(key: string): string | null {
      if (typeof window === "undefined") return null;
      return window.localStorage.getItem(storageKey(key));
    },
    remove(key: string): void {
      if (typeof window === "undefined") return;
      window.localStorage.removeItem(storageKey(key));
      window.dispatchEvent(new CustomEvent(eventName(key), { detail: null }));
    },
    subscribe(key: string, refresh: () => void): () => void {
      if (typeof window === "undefined") return () => {};
      const event = eventName(key);
      window.addEventListener(event, refresh);
      window.addEventListener("storage", refresh);
      return () => {
        window.removeEventListener(event, refresh);
        window.removeEventListener("storage", refresh);
      };
    },
    writeJson(key: string, value: unknown): void {
      if (typeof window === "undefined") return;
      window.localStorage.setItem(storageKey(key), JSON.stringify(value));
      window.dispatchEvent(new CustomEvent(eventName(key), { detail: value }));
    },
    writeText(key: string, value: string): void {
      if (typeof window === "undefined") return;
      window.localStorage.setItem(storageKey(key), value);
      window.dispatchEvent(new CustomEvent(eventName(key), { detail: value }));
    },
  };
}
