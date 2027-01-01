import { Crosshair, Highlighter, MousePointer2, PenTool, Signature, SlidersHorizontal, TextCursor, Type } from "lucide-react";
import { DockBreak, DockButton, DockGroup, DockZoom, PaneDock } from "@/ui/workbench/listPane/PaneDock";

const COMMENT = [
  { tool: "select", icon: MousePointer2, label: "Select", title: "Select words, a thing or an area" },
  { tool: "words", icon: TextCursor, label: "Select text" },
  { tool: "area", icon: Crosshair, label: "Select an area" },
  { tool: "highlight", icon: Highlighter, label: "Highlight", marks: true },
] as const;
const EDIT = [
  { tool: "text", icon: Type, label: "Add text", marks: true },
  { tool: "draw", icon: PenTool, label: "Draw", marks: true },
  { tool: "sign", icon: Signature, label: "Sign", marks: true },
] as const;
export type PdfDockTool = (typeof COMMENT | typeof EDIT)[number]["tool"];

/** The everyday PDF tools over the page. The last button opens the toolbar, which has every tool. */
export function PdfDock({ tool, onTool, canMark, toolsId, toolsShown, attention, onTools, ...size }: {
  tool: string;
  onTool: (tool: PdfDockTool) => void;
  /** The file can be written now. */
  canMark: boolean;
  toolsId: string;
  toolsShown: boolean;
  /** Something waits in the toolbar. */
  attention: boolean;
  onTools: () => void;
} & Parameters<typeof DockZoom>[0]) {
  const buttons = (tools: typeof COMMENT | typeof EDIT) => tools.map(({ tool: name, icon, label, ...rest }) => (
    <DockButton key={name} icon={icon} label={label} title={"title" in rest ? rest.title : label} disabled={"marks" in rest && !canMark}
      aria-pressed={tool === name} onClick={() => onTool(tool === name ? "select" : name)} />
  ));
  return (
    <PaneDock label="Tools for the PDF">
      <DockGroup label="Comment">{buttons(COMMENT)}</DockGroup>
      <DockBreak />
      <DockGroup label="Edit">{buttons(EDIT)}</DockGroup>
      <DockBreak />
      <DockZoom {...size} />
      <DockBreak />
      <DockButton icon={SlidersHorizontal} label="PDF tools" title="All PDF tools" aria-expanded={toolsShown} aria-controls={toolsId}
        data-attention={attention ? "" : undefined} onClick={onTools} />
    </PaneDock>
  );
}
