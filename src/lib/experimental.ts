export interface ExperimentalSettings {
  externalEditorCommand: string;
}

const STORAGE_KEY = "lens.experimental.v1";

export const DEFAULT_EXPERIMENTAL_SETTINGS: ExperimentalSettings = {
  externalEditorCommand: "",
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
  };
}
