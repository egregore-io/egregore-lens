import { FilePlus2 } from "lucide-react";
import { ChatDockRow, type ChatDockEntryProps } from "../ChatDock";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import type { FileBlock, FileManagerState } from "@/lib/types";

// Shows "N file(s) changed +X -Y" when the file_manager scaffold reports
// modified files for the active turn. Hidden when there's nothing to show.
// +/- counts are placeholders until egregore-side surfaces real diff stats.

export function ChangesDockRow({ dismiss }: ChatDockEntryProps) {
  const summary = useDiffSummary();
  if (!summary) return null;

  return (
    <ChatDockRow
      icon={<FilePlus2 className="size-3.5" />}
      onDismiss={dismiss}
    >
      <span>
        {summary.fileCount} file{summary.fileCount === 1 ? "" : "s"} changed
      </span>
      <span className="text-emerald-400">+{summary.added}</span>
      <span className="text-destructive">-{summary.removed}</span>
    </ChatDockRow>
  );
}

interface DiffSummary {
  fileCount: number;
  added: number;
  removed: number;
}

function useDiffSummary(): DiffSummary | null {
  const { snapshot } = useWorkspace();
  if (!snapshot || !snapshot.scaffolds) return null;
  const fm = snapshot.scaffolds.find((s) => s.type === "file_manager");
  if (!fm) return null;
  const state = fm.state as FileManagerState;
  const files = state?.files;
  if (!files) return null;
  let count = 0;
  for (const block of Object.values(files)) {
    if ((block as FileBlock)?.modified) count++;
  }
  if (count === 0) return null;
  return { fileCount: count, added: 0, removed: 0 };
}
