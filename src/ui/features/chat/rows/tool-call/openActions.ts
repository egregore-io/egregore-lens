import { isAbsoluteLocalPath } from "@/files/paths";
import type { ToolCallChip } from "@/lib/types";
import { requestNoteOpen } from "@/stores/workbench/notes";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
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
// the touched file in the rail Editor, internal_notes calls focus the note pane.
// Null when the call has nothing to open.
export function toolOpenAction(
  chip: ToolCallChip,
  xml: ParsedXml | null,
  rawResponse: string | null,
): ToolOpenAction | null {
  if (isInternalNotesTool(chip, xml)) {
    const target = noteTargetFromTool(chip, xml);
    // Without an id or content there is nothing to resolve — opening would
    // previously guess at an unrelated note.
    const hasTarget = Boolean(target.noteId || target.content);
    return {
      disabled: !hasTarget,
      label: "Open note",
      run: () => {
        if (!hasTarget) return;
        requestPaneActivation("internal_notes");
        // The notes surface consumes pending requests on mount — no event
        // timing to race.
        requestNoteOpen({
          content: target.content,
          noteId: target.noteId,
          operation: target.operation,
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
        openChatFileInRail(path);
      },
    };
  }

  const path = touchedFile(chip);
  return path === null ? null : { disabled: false, label: "Open file", run: () => { openChatFileInRail(path); } };
}

/** The file that a step read or wrote, where the step names it by its full path. */
export function touchedFile(chip: ToolCallChip): string | null {
  const { command, path } = chip.params;
  return !command && typeof path === "string" && isAbsoluteLocalPath(path) ? path : null;
}
