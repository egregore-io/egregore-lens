import { Identicon } from "@/ui/design/primitives/display/Identicon";
import type { PanePickerRow } from "@/ui/workbench/protocol/panePickerSource";
import type { WindowEntry } from "./windowEntry";

/** What stands in a line, in a folder as well as among what was found. */
export function PaneRow({ row, Sign }: { row: PanePickerRow; Sign: WindowEntry["Sign"] }) {
  return (
    <>
      {row.face ? <Identicon seed={row.face} className="lens-new-pane-face" /> : <span className="lens-new-pane-sign"><Sign className="lens-new-pane-icon" /></span>}
      <span className="lens-new-pane-row-words">
        <b title={row.label}>{row.label}</b>
        {row.note ? <small>{row.note}</small> : null}
      </span>
      {row.state ? <span className="lens-new-pane-row-state" data-tone={row.tone}>{row.state}</span> : null}
    </>
  );
}
