export type ChatRendererMode = "dom" | "canvas" | "codex";

export interface ExperimentalSettings {
  externalEditorCommand: string;
  chatRenderer: ChatRendererMode;
  contextExplorerEnabled: boolean;
  contextExplorerMaxChars: number;
  contextExplorerShowMetadata: boolean;
}

const STORAGE_KEY = "lens.experimental.v1";

export const DEFAULT_EXPERIMENTAL_SETTINGS: ExperimentalSettings = {
  externalEditorCommand: "",
  chatRenderer: "dom",
  contextExplorerEnabled: true,
  contextExplorerMaxChars: 24_000,
  contextExplorerShowMetadata: true,
};

export function readExperimentalSettings(): ExperimentalSettings {
  if (typeof window === "undefined") return DEFAULT_EXPERIMENTAL_SETTINGS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_EXPERIMENTAL_SETTINGS;
    return normalizeExperimentalSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_EXPERIMENTAL_SETTINGS;
  }
}

export function writeExperimentalSettings(settings: ExperimentalSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Keep the in-memory setting alive if storage is unavailable.
  }
}

export function normalizeExperimentalSettings(input: unknown): ExperimentalSettings {
  const candidate =
    typeof input === "object" && input !== null
      ? (input as Partial<ExperimentalSettings>)
      : {};
  return {
    externalEditorCommand:
      typeof candidate.externalEditorCommand === "string"
        ? candidate.externalEditorCommand
        : DEFAULT_EXPERIMENTAL_SETTINGS.externalEditorCommand,
    chatRenderer:
      candidate.chatRenderer === "dom" ||
      candidate.chatRenderer === "canvas" ||
      candidate.chatRenderer === "codex"
        ? candidate.chatRenderer
        : DEFAULT_EXPERIMENTAL_SETTINGS.chatRenderer,
    contextExplorerEnabled:
      typeof candidate.contextExplorerEnabled === "boolean"
        ? candidate.contextExplorerEnabled
        : DEFAULT_EXPERIMENTAL_SETTINGS.contextExplorerEnabled,
    contextExplorerMaxChars:
      typeof candidate.contextExplorerMaxChars === "number" &&
      Number.isFinite(candidate.contextExplorerMaxChars)
        ? Math.min(100_000, Math.max(2_000, candidate.contextExplorerMaxChars))
        : DEFAULT_EXPERIMENTAL_SETTINGS.contextExplorerMaxChars,
    contextExplorerShowMetadata:
      typeof candidate.contextExplorerShowMetadata === "boolean"
        ? candidate.contextExplorerShowMetadata
        : DEFAULT_EXPERIMENTAL_SETTINGS.contextExplorerShowMetadata,
  };
}
