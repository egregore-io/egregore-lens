// User-facing names for mounted scaffold types. Internal control scaffolds
// are runtime plumbing and never shown.
const INTERNAL_SCAFFOLD_TYPES = new Set(["egregore_control", "system_control"]);

export function scaffoldDisplayName(type: string): string {
  switch (type) {
    case "file_manager":
      return "files";
    case "internal_notes":
      return "notes";
    case "task_list":
      return "tasks";
    default:
      return type.replace(/_/g, " ");
  }
}

export function visibleScaffoldNames(types: string[]): string[] {
  return types
    .filter((type) => type && !INTERNAL_SCAFFOLD_TYPES.has(type))
    .map(scaffoldDisplayName);
}
