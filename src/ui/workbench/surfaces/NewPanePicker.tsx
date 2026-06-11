import type { ComponentType, SVGProps } from "react";
import {
  FileDiff,
  FileJson2,
  MessageSquarePlus,
  NotebookPen,
  SquareTerminal,
} from "lucide-react";
import type {
  PaneContributionRenderProps,
  SurfaceKind,
} from "@/ui/workbench/protocol";
import { useLayoutPort } from "@/stores/workbench/layout";
import "./new-pane-picker.css";

// Blank-canvas surface opened by the side tab bar's "+": pick what this
// pane becomes. Every card maps to a REAL surface kind — no dead options
// (PRODUCT.md bans affordances that don't connect to capability).
const PICKER_OPTIONS: Array<{
  kind: SurfaceKind;
  title: string;
  label: string;
  hint: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
}> = [
  {
    kind: "explorer",
    title: "Explorer",
    label: "Files",
    hint: "Browse project files",
    Icon: FileDiff,
  },
  {
    kind: "shell",
    title: "Terminal",
    label: "Terminal",
    hint: "Start an interactive shell",
    Icon: SquareTerminal,
  },
  {
    kind: "context",
    title: "Context",
    label: "Context",
    hint: "Inspect the agent's context",
    Icon: FileJson2,
  },
  {
    kind: "chat",
    title: "Side chat",
    label: "Side chat",
    hint: "Start a side conversation",
    Icon: MessageSquarePlus,
  },
  {
    kind: "events",
    title: "Notes",
    label: "Notes",
    hint: "Open the session notes",
    Icon: NotebookPen,
  },
];

export function NewPanePicker(props: PaneContributionRenderProps) {
  const layout = useLayoutPort();
  const region = props.slot === "bottom" ? "bottom" : "right";

  return (
    <div className="lens-new-pane u-stack u-center u-flex-1 u-min-h-0">
      <div className="lens-new-pane-grid">
        {PICKER_OPTIONS.map((option) => (
          <button
            key={option.kind}
            type="button"
            className="lens-new-pane-card u-stack"
            onClick={() =>
              layout.replaceRegionSurface(region, {
                kind: option.kind,
                title: option.title,
              })
            }
          >
            <option.Icon className="lens-new-pane-card-icon" />
            <span className="lens-new-pane-card-label">{option.label}</span>
            <span className="lens-new-pane-card-hint">{option.hint}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
