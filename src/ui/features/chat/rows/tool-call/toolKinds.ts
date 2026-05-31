import type { ToolCallChip } from "@/lib/types";
import type { ParsedXml } from "./types";
import { stringParam } from "./values";
import { xmlAttr } from "./xml";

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
