export type ExperimentalSettings = {
  externalEditorCommand: string;
  contextExplorerEnabled: boolean;
  contextExplorerMaxChars: number;
  contextExplorerShowMetadata: boolean;
  // Editor preview features (dev and prealpha builds only; release builds
  // ignore both). Vim needs both on.
  editorPreview: boolean;
  editorVim: boolean;
  // T-1561 rollback switch: off, Mock-ups reads no design-run.json and every board file opens in
  // ordinary file review. Manifests, revisions, threads and approval evidence stay on disk.
  designRuns: boolean;
};

const STORAGE_KEY = "lens.experimental.v1";

export const DEFAULT_EXPERIMENTAL_SETTINGS: ExperimentalSettings = {
  externalEditorCommand: "",
  contextExplorerEnabled: true,
  contextExplorerMaxChars: 24_000,
  contextExplorerShowMetadata: true,
  editorPreview: false,
  editorVim: false,
  designRuns: true,
};

// The last write that could not be saved: until a save succeeds, it is what
// readers see, so a change (an opt-out) takes effect in this window at once
// instead of readers going back to the older stored value.
let unsaved: ExperimentalSettings | null = null;

export function readExperimentalSettings(): ExperimentalSettings {
  if (typeof window === "undefined") return DEFAULT_EXPERIMENTAL_SETTINGS;
  if (unsaved) return unsaved;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_EXPERIMENTAL_SETTINGS;
    return normalizeExperimentalSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_EXPERIMENTAL_SETTINGS;
  }
}

// Readers outside the settings provider (the editor) subscribe here; every
// write notifies them, and they re-read.
const listeners = new Set<() => void>();
export function subscribeExperimentalSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function writeExperimentalSettings(settings: ExperimentalSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    unsaved = null;
  } catch {
    // Storage is unavailable: keep the new setting in memory for this window.
    unsaved = normalizeExperimentalSettings(settings);
  }
  for (const listener of listeners) listener();
}

export function normalizeExperimentalSettings(
  input: unknown,
): ExperimentalSettings {
  const candidate =
    typeof input === "object" && input !== null
      ? (input as Partial<ExperimentalSettings>)
      : {};
  return {
    externalEditorCommand:
      typeof candidate.externalEditorCommand === "string"
        ? candidate.externalEditorCommand
        : DEFAULT_EXPERIMENTAL_SETTINGS.externalEditorCommand,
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
    editorPreview: candidate.editorPreview === true,
    editorVim: candidate.editorVim === true,
    designRuns: candidate.designRuns !== false,
  };
}
