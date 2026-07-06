import type { ComponentType, SVGProps } from "react";
import {
  FileDiff,
  MessageSquarePlus,
  NotebookPen,
  ScrollText,
  SquareTerminal,
} from "lucide-react";
import type {
  PaneContributionRenderProps,
  SurfaceKind,
} from "@/ui/workbench/protocol";
import {
  listPanePickerContributions,
  panePickerOpenInput,
} from "@/ui/workbench/protocol/panePickerContribution";
import { useLayoutPort } from "@/stores/workbench/layout";
import "./new-pane-picker.css";

// Blank-canvas surface opened by the side tab bar's "+": pick what this
// pane becomes. Every card maps to a REAL surface kind — no dead options
// (PRODUCT.md bans affordances that don't connect to capability).
const PICKER_TESTIDS: Partial<Record<SurfaceKind, string>> = {
  explorer: "newpane-files",
  shell: "newpane-terminal",
  chat: "newpane-side-chat",
  events: "newpane-notes",
  logs: "newpane-logs",
};

const ICONS: Record<string, ComponentType<SVGProps<SVGSVGElement>>> = {
  FileDiff,
  MessageSquarePlus,
  NotebookPen,
  ScrollText,
  SquareTerminal,
};

export function NewPanePicker(props: PaneContributionRenderProps) {
  const layout = useLayoutPort();
  const options = listPanePickerContributions();

  return (
    <div className="lens-new-pane u-stack u-center u-flex-1 u-min-h-0">
      <div className="lens-new-pane-grid">
        {options.map((option) => {
          const Icon = ICONS[option.icon ?? ""] ?? MessageSquarePlus;
          const kind = option.open.surfaceId as SurfaceKind;
          return (
            <button
              key={option.id}
              type="button"
              className="lens-new-pane-card u-stack"
              data-testid={PICKER_TESTIDS[kind]}
              onClick={() =>
                // props.paneId is the CONTRIBUTION id ("new_pane"); the layout
                // needs the surface instance id carried on the pane.
                layout.convertSurface(
                  props.pane.surfaceId ?? props.pane.id,
                  panePickerOpenInput(option),
                )
              }
            >
              <Icon className="lens-new-pane-card-icon" />
              <span className="lens-new-pane-card-label">{option.title}</span>
              {option.description ? (
                <span className="lens-new-pane-card-hint">
                  {option.description}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
