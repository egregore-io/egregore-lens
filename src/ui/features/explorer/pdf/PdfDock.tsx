import { Highlighter, MousePointer2, PenTool, Signature, SlidersHorizontal, Sparkles, StickyNote, Type } from "lucide-react";
import { DockBreak, DockButton, DockZoom, PaneDock } from "@/ui/workbench/listPane/PaneDock";

const TOOLS = [
  { tool: "highlight", icon: Highlighter, label: "Highlight" },
  { tool: "note", icon: StickyNote, label: "Note" },
  { tool: "text", icon: Type, label: "Text", spare: true },
  { tool: "draw", icon: PenTool, label: "Draw", spare: true },
  { tool: "sign", icon: Signature, label: "Sign", spare: true },
] as const;
export type PdfDockTool = "select" | (typeof TOOLS)[number]["tool"];

/** The everyday PDF tools over the page. The last button opens the toolbar, which has every tool. */
export function PdfDock({ tool, onTool, canMark, askReason, onAsk, toolsId, toolsShown, attention, onTools, ...size }: {
  tool: string;
  onTool: (tool: PdfDockTool) => void;
  /** The file can be written now. */
  canMark: boolean;
  /** Why nobody can be asked, or null. */
  askReason: string | null;
  onAsk: () => void;
  toolsId: string;
  toolsShown: boolean;
  /** Something waits in the toolbar. */
  attention: boolean;
  onTools: () => void;
} & Parameters<typeof DockZoom>[0]) {
  return (
    <PaneDock label="Tools for the PDF">
      <DockButton icon={MousePointer2} label="Select" aria-pressed={tool === "select"} onClick={() => onTool("select")} />
      {TOOLS.map(({ tool: name, icon, label, ...rest }) => (
        <DockButton key={name} icon={icon} label={label} spare={"spare" in rest} disabled={!canMark} aria-pressed={tool === name}
          onClick={() => onTool(tool === name ? "select" : name)} />
      ))}
      <DockButton icon={Sparkles} label="Ask an agent about this PDF" title={askReason ?? "Ask an agent about this PDF, Ctrl+K"}
        disabled={askReason !== null} onClick={onAsk} />
      <DockBreak />
      <DockZoom {...size} />
      <DockBreak />
      <DockButton icon={SlidersHorizontal} label="PDF tools" title="All PDF tools" aria-expanded={toolsShown} aria-controls={toolsId}
        data-attention={attention ? "" : undefined} onClick={onTools} />
    </PaneDock>
  );
}
