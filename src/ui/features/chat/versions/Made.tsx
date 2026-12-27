// What came out of the work, under the answer: the files that were changed and the pictures.
import { memo, useState } from "react";
import { FileImage, FilePen } from "lucide-react";
import type { ToolCallChip } from "@/lib/types";
import { isAbsoluteLocalPath } from "@/files/paths";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { toolImagePath } from "../rows/ToolCallRow";
import { Lines } from "./Steps";
import { madePicture, plural, stepText, totalLines } from "./stepWords";

const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const MOST_PICTURES = 3;

export const Made = memo(function Made({ calls, waits }: {
  calls: readonly ToolCallChip[];
  /** Keeps its room and is not shown yet. */
  waits: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const done = calls.filter((call) => !call.words && call.status === "done");
  // A picture that was made has a button of its own.
  const edits = done.filter((call) => stepText(call).kind === "edit" && !madePicture(call));
  const files = [...new Set(edits.flatMap((call) => stepText(call).files))];
  const pictures = [...new Set(done.flatMap((call) => { const path = toolImagePath(call); return path && isAbsoluteLocalPath(path) ? [path] : []; }))];
  if (!files.length && !pictures.length) return null;
  const lines = totalLines(edits);
  const only = files.length === 1 && isAbsoluteLocalPath(files[0]!) ? files[0]! : null;
  return (
    <div className="lens-chat-made" data-waits={waits || undefined}>
      {files.length ? (
        <button type="button" aria-expanded={only ? undefined : open} title={only ? `Open ${only}` : undefined}
          onClick={() => { if (only) openChatFileInRail(only); else setOpen(!open); }}>
          <FilePen aria-hidden />{only ? nameOf(only) : `${plural(files.length, "file")} changed`}{lines ? <small><Lines lines={lines} /></small> : null}
        </button>
      ) : null}
      {(all ? pictures : pictures.slice(0, MOST_PICTURES)).map((path) => (
        <button key={path} type="button" title={`Open ${path}`} onClick={() => { openChatFileInRail(path); }}><FileImage aria-hidden />{nameOf(path)}</button>
      ))}
      {pictures.length > MOST_PICTURES && !all ? <button type="button" onClick={() => setAll(true)}>{pictures.length - MOST_PICTURES} more</button> : null}
      {open && !only ? (
        <ul>{files.map((path) => (
          <li key={path}>{isAbsoluteLocalPath(path)
            ? <button type="button" className="lens-chat-quiet-button" title={`Open ${path}`} onClick={() => { openChatFileInRail(path); }}>{nameOf(path)}</button>
            : <span title={path}>{path}</span>}</li>
        ))}</ul>
      ) : null}
    </div>
  );
});
