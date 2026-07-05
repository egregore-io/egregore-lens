import type { ToolCallChip } from "@/lib/types";
import type { ParsedXml } from "./types";
import { stringParam } from "./values";
import { xmlAttr } from "./xml";

/* Visual kind for chip differentiation — drives the per-kind tint and glyph
   on ToolCallRow (data-kind attribute). Order matters: first match wins. */
export type ToolChipKind =
  | "shell"
  | "edit"
  | "read"
  | "search"
  | "web"
  | "notes"
  | "nexus"
  | "other";

export function toolChipKind(chip: ToolCallChip): ToolChipKind {
  const haystack = [
    chip.name,
    stringParam(chip.params.operation),
    stringParam(chip.params.action),
    stringParam(chip.params.mode),
  ]
    .join(" ")
    .toLowerCase();
  if (chip.name.toLowerCase().startsWith("nexus")) return "nexus";
  if (isShellTool(chip)) return "shell";
  if (haystack.includes("internal_notes")) return "notes";
  if (/\b(edit|write|create|apply_patch|patch|delete|move|rename|mkdir)\b/.test(haystack)) {
    return "edit";
  }
  if (/\b(search|grep|glob|find)\b/.test(haystack) || typeof chip.params.query === "string") {
    return "search";
  }
  if (/\b(web|fetch|http|url|browse)\b/.test(haystack) || typeof chip.params.url === "string") {
    return "web";
  }
  if (
    /\b(read|open|list|preview|inspect|cat|view)\b/.test(haystack) ||
    typeof chip.params.path === "string"
  ) {
    return "read";
  }
  return "other";
}

export function isShellTool(chip: ToolCallChip): boolean {
  const name = chip.name.toLowerCase();
  return (
    name.includes("shell") ||
    typeof chip.params.command === "string" ||
    typeof chip.params.cmd === "string"
  );
}

export function isPassiveReadTool(chip: ToolCallChip, xml: ParsedXml | null): boolean {
  if (isShellTool(chip)) return false;
  const haystack = [
    chip.name,
    stringParam(chip.params.operation),
    stringParam(chip.params.action),
    stringParam(chip.params.mode),
    xmlAttr(xml, "tool_name"),
    xmlAttr(xml, "operation"),
  ]
    .join(" ")
    .toLowerCase();
  return /\b(read|open|list|search|grep|find|preview|inspect)\b/.test(haystack);
}

export function isInternalNotesTool(chip: ToolCallChip, xml: ParsedXml | null): boolean {
  const name = chip.name.toLowerCase();
  const scaffoldType = xmlAttr(xml, "scaffold_type").toLowerCase();
  const toolName = xmlAttr(xml, "tool_name").toLowerCase();
  return (
    name.includes("internal_notes") ||
    scaffoldType === "internal_notes" ||
    toolName.includes("internal_notes")
  );
}

export function isFileManagerTool(chip: ToolCallChip, xml: ParsedXml | null): boolean {
  const name = chip.name.toLowerCase();
  const scaffoldType = xmlAttr(xml, "scaffold_type").toLowerCase();
  const toolName = xmlAttr(xml, "tool_name").toLowerCase();
  return (
    name.includes("file_manager") ||
    name.includes("file-manager") ||
    scaffoldType === "file_manager" ||
    toolName.includes("file_manager") ||
    toolName.includes("file-manager")
  );
}
