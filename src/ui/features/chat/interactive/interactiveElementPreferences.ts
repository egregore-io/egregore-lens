import { createBoundedLocalRecords } from "./boundedLocalRecords";
import type { InteractiveElementMode } from "./interactiveElementRegistry";

type Preferences = {
  mode?: InteractiveElementMode;
  dismissed?: boolean;
  expanded?: boolean;
  expandedAfterCompletion?: boolean;
};

export const interactiveElementPreferences = createBoundedLocalRecords<Preferences>({
  storageKey: "lens.interactive-elements.preferences.v1",
  maxRecords: 200,
  read(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const { mode, dismissed, expanded, expandedAfterCompletion } = record;
    return {
      mode: mode === "interactive" || mode === "sterile" ? mode : undefined,
      dismissed: dismissed === true,
      expanded: typeof expanded === "boolean" ? expanded : undefined,
      expandedAfterCompletion: typeof expandedAfterCompletion === "boolean" ? expandedAfterCompletion : undefined,
    };
  },
});

export function updateInteractiveElementPreferences(key: string, patch: Preferences) {
  interactiveElementPreferences.update(key, (previous) => ({ ...previous, ...patch }));
}
