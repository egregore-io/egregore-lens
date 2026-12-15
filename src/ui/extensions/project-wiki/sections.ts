// The backend seeds these seven page collections. A project can add its own.
export type NerveSectionId = "plans" | "specs" | "briefs" | "reports" | "documents" | "decisions" | "rcas";
export type NerveSection = Readonly<{ id: NerveSectionId; label: string }>;
export const NERVE_SECTIONS: readonly NerveSection[] = [
  { id: "plans", label: "Plans" },
  { id: "specs", label: "Specs" },
  { id: "briefs", label: "Briefs" },
  { id: "reports", label: "Reports" },
  { id: "documents", label: "Documents" },
  { id: "decisions", label: "Decisions" },
  { id: "rcas", label: "RCAs" },
];

export const NERVE_SECTION_IDS: readonly NerveSectionId[] = NERVE_SECTIONS.map((section) => section.id);

const LABELS = new Map<string, string>(NERVE_SECTIONS.map((section) => [section.id, section.label]));

export function isNerveSectionId(value: unknown): value is NerveSectionId {
  return typeof value === "string" && LABELS.has(value);
}

/** The label for a section id; an unknown id (a project's own section) shows as written. */
export function nerveSectionLabel(id: string): string {
  return LABELS.get(id) ?? id;
}

/** The seeded sections, as A2 seeds them: (id, template, icon). */
export const SECTION_DEFAULTS: ReadonlyArray<readonly [string, string, string]> = [
  ["plans", "plan", "compass"],
  ["specs", "design", "layers"],
  ["briefs", "brief", "bookOpen"],
  ["reports", "report-24h", "activity"],
  ["documents", "note", "bookOpen"],
  ["decisions", "decision", "check"],
  ["rcas", "rca", "activity"],
];
