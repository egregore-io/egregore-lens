import type { ToolCallChip } from "@/lib/types";
import type { ParsedXml } from "./types";
import { stringParam } from "./values";
import { decodeXmlEntities, xmlAttr } from "./xml";

export function fileManagerTargetFromTool(
  chip: ToolCallChip,
  xml: ParsedXml | null,
  rawResponse: string | null,
) {
  const operation = fileManagerOperation(chip, xml);
  const path = fileManagerPath(chip, xml, rawResponse);
  const title = path ? filenameFromPath(path) || path : titleForFileManagerOperation(operation);
  const subtitle = fileManagerSubtitle(operation, path);
  const stats = fileManagerStats(chip, operation);
  return { operation, path, stats, subtitle, title };
}

export function noteTargetFromTool(chip: ToolCallChip, xml: ParsedXml | null) {
  const operation = noteOperation(chip, xml);
  const content =
    stringParam(chip.params.content) ||
    stringParam(chip.params.note) ||
    stringParam(chip.params.text);
  const explicitTitle =
    stringParam(chip.params.title) ||
    filenameFromPath(stringParam(chip.params.path)) ||
    stringParam(chip.params.name);
  const title = explicitTitle || titleFromContent(content) || titleForOperation(operation);
  const noteId = stringParam(chip.params.id) || xmlAttr(xml, "note_id");
  const subtitle =
    operation === "update"
      ? "Updated document · MD"
      : operation === "remove"
        ? "Removed document · MD"
        : "Document · MD";

  return { content, noteId, operation, subtitle, title };
}

function fileManagerOperation(chip: ToolCallChip, xml: ParsedXml | null): string {
  const joined = `${chip.name} ${xmlAttr(xml, "tool_name")}`.toLowerCase();
  if (joined.includes("edit") || joined.includes("patch")) return "edit";
  if (joined.includes("write") || joined.includes("create")) return "write";
  if (joined.includes("read") || joined.includes("open")) return "read";
  if (joined.includes("close") || joined.includes("remove")) return "close";
  return "file";
}

function fileManagerPath(
  chip: ToolCallChip,
  xml: ParsedXml | null,
  rawResponse: string | null,
): string {
  const fromParams =
    stringParam(chip.params.path) ||
    stringParam(chip.params.file_path) ||
    stringParam(chip.params.file) ||
    stringParam(chip.params.target_path);
  if (fromParams) return fromParams;

  const fromXml =
    xmlAttr(xml, "path") ||
    xmlAttr(xml, "file_path") ||
    xmlAttr(xml, "target_path");
  if (fromXml) return fromXml;

  const decoded = decodeXmlEntities(rawResponse ?? xml?.body ?? "");
  const quotedPath = decoded.match(
    /(?:path|file_path|target_path)\s*[:=]\s*["']([^"'\n]+)["']/i,
  );
  if (quotedPath?.[1]) return quotedPath[1];

  const linePath = decoded.match(
    /(?:read|wrote|written|edited|updated|closed|opened)\s+(?:file\s+)?`?([~/.\w -][^`\n]+?)`?(?:\.|\n|$)/i,
  );
  return linePath?.[1]?.trim() ?? "";
}

function fileManagerSubtitle(operation: string, path: string): string {
  const suffix = path ? "file" : "file_manager";
  if (operation === "edit") return `Edited ${suffix}`;
  if (operation === "write") return `Wrote ${suffix}`;
  if (operation === "read") return `Opened ${suffix}`;
  if (operation === "close") return `Closed ${suffix}`;
  return "File manager";
}

function titleForFileManagerOperation(operation: string): string {
  if (operation === "edit") return "Edited file";
  if (operation === "write") return "Wrote file";
  if (operation === "read") return "Opened file";
  if (operation === "close") return "Closed file";
  return "File operation";
}

function fileManagerStats(
  chip: ToolCallChip,
  operation: string,
): { added: number; removed: number } | null {
  const oldText =
    stringParam(chip.params.old_text) ||
    stringParam(chip.params.before) ||
    stringParam(chip.params.search);
  const newText =
    stringParam(chip.params.new_text) ||
    stringParam(chip.params.after) ||
    stringParam(chip.params.replace);
  if (operation === "edit" && (oldText || newText)) {
    return {
      added: countLogicalLines(newText),
      removed: countLogicalLines(oldText),
    };
  }

  const content = stringParam(chip.params.content) || stringParam(chip.params.text);
  if (operation === "write" && content) {
    return { added: countLogicalLines(content), removed: 0 };
  }

  return null;
}

function countLogicalLines(value: string): number {
  if (!value) return 0;
  const normalized = value.replace(/\r\n/g, "\n");
  if (!normalized) return 0;
  return normalized.endsWith("\n")
    ? normalized.split("\n").length - 1
    : normalized.split("\n").length;
}

function noteOperation(chip: ToolCallChip, xml: ParsedXml | null): string {
  const joined = `${chip.name} ${xmlAttr(xml, "tool_name")}`.toLowerCase();
  if (joined.includes("update")) return "update";
  if (joined.includes("remove") || joined.includes("delete")) return "remove";
  if (joined.includes("append") || joined.includes("add")) return "append";
  return "note";
}

function titleForOperation(operation: string): string {
  if (operation === "update") return "Updated internal note";
  if (operation === "remove") return "Removed internal note";
  return "Internal note";
}

function titleFromContent(content: string): string {
  const first = content.split(/\r?\n/).find((line) => line.trim()) ?? "";
  const clean = stripMarkdownInline(first);
  if (!clean) return "";
  const words = clean.split(/\s+/).slice(0, 8).join(" ");
  return words.length >= clean.length ? words : `${words}...`;
}

function stripMarkdownInline(content: string): string {
  return content
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function filenameFromPath(path: string): string {
  if (!path) return "";
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}
