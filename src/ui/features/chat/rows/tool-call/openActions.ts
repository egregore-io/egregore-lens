import type { ToolCallChip } from "@/lib/types";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { requestPaneActivation } from "@/ui/workbench/routing";
import type { ParsedXml } from "./types";
import {
  isFileManagerTool,
  isInternalNotesTool,
} from "./toolKinds";
import {
  fileManagerTargetFromTool,
  noteTargetFromTool,
} from "./toolTargets";

export interface ToolOpenAction {
  label: string;
  disabled: boolean;
  run: () => void;
}

// Direct "Open …" entry for the row's status menu — file_manager calls focus
// the touched file in the explorer, internal_notes calls focus the note pane.
// Null when the call has nothing to open.
export function toolOpenAction(
  chip: ToolCallChip,
  xml: ParsedXml | null,
  rawResponse: string | null,
): ToolOpenAction | null {
  if (isInternalNotesTool(chip, xml)) {
    const target = noteTargetFromTool(chip, xml);
    return {
      disabled: false,
      label: "Open note",
      run: () => {
        requestPaneActivation("internal_notes");
        // The notes surface listens only once mounted; re-dispatch across
        // two frames so the event lands after activation mounts it.
        const openNote = () => {
          window.dispatchEvent(
            new CustomEvent("lens:open-note", {
              detail: {
                content: target.content,
                noteId: target.noteId,
                operation: target.operation,
              },
            }),
          );
        };
        openNote();
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(openNote);
        });
      },
    };
  }

  if (isFileManagerTool(chip, xml)) {
    const target = fileManagerTargetFromTool(chip, xml, rawResponse);
    const path = target.path;
    return {
      disabled: !path,
      label: "Open file",
      run: () => {
        if (!path) return;
        requestPaneActivation("file_manager");
        requestExplorerFileOpen(path);
      },
    };
  }

  return null;
}
