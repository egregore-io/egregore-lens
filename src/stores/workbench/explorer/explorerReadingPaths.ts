import type { ToolCallChip } from "@/lib/types";
import { stringParam } from "@/ui/features/chat/rows/tool-call/values";

/**
 * Build the set of file paths the agent is actively touching right now.
 *
 * A path is "being read" when a ToolCallChip with status "running" carries a
 * resolvable file path in its params (path / file_path / file / target_path).
 * This mirrors the old collectReadingPaths helper that lived in FileTreePane
 * before it was removed.
 */
export function collectReadingPaths(toolCalls: ToolCallChip[]): Set<string> {
  const paths = new Set<string>();
  for (const chip of toolCalls) {
    if (chip.status !== "running") continue;
    const path =
      stringParam(chip.params.path) ||
      stringParam(chip.params.file_path) ||
      stringParam(chip.params.file) ||
      stringParam(chip.params.target_path);
    if (path) paths.add(path);
  }
  return paths;
}
