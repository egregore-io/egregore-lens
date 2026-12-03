import type { ComponentType, SVGProps } from "react";
import {
  FileDiff,
  Globe,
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
  isPanePickerEligible,
  listPanePickerContributions,
  panePickerOpenInput,
} from "@/ui/workbench/protocol/panePickerContribution";
import type { PanePickerSnapshot } from "@/ui/workbench/protocol/panePickerContribution";
import { useLayoutPort } from "@/stores/workbench/layout";
import { isLocalShellBinding, withLocalShellCwd } from "@/ui/terminal/localShell";
import {
  LOCAL_SHELL_CWD_PENDING_REASON,
  useLocalShellCwdFor,
} from "@/ui/terminal/useLocalShellCwd";
import "./new-pane-picker.css";

// Blank-canvas surface opened by the side tab bar's "+": pick what this
// pane becomes. Every card maps to a REAL surface kind — no dead options
// (PRODUCT.md bans affordances that don't connect to capability).
const PICKER_TESTIDS: Partial<Record<SurfaceKind, string>> = {
  files: "newpane-files",
  browser: "newpane-browser",
  terminal: "newpane-terminal",
  chat: "newpane-side-chat",
  events: "newpane-notes",
  logs: "newpane-logs",
};

const ICONS: Record<string, ComponentType<SVGProps<SVGSVGElement>>> = {
  FileDiff,
  Globe,
  MessageSquarePlus,
  NotebookPen,
  ScrollText,
  SquareTerminal,
};

export function NewPanePicker(props: PaneContributionRenderProps) {
  const layout = useLayoutPort();
  // T-970: the Terminal card's local shell starts in the active project's
  // folder (home only when there is none), stamped at click time. While the
  // folder is still being read the card waits: opening now would pin a home
  // shell for good (one shell per folder).
  const shellCwd = useLocalShellCwdFor(layout);
  // Capture the active-context snapshot ONCE from the picker's own pane (the
  // frozen render input). We never re-read focus/active-pane globals after this
  // — eligibility and materialization both use this same snapshot (C16 §2.5).
  const sourcePaneId = props.pane.surfaceId ?? props.pane.id;
  const snapshot: PanePickerSnapshot = {
    sourcePaneId,
    ...(props.pane.paneContextBinding !== undefined
      ? { paneContextBinding: props.pane.paneContextBinding }
      : {}),
    ...(props.pane.contextScopeBinding !== undefined
      ? { contextScopeBinding: props.pane.contextScopeBinding }
      : {}),
  };
  const options = listPanePickerContributions().filter((option) =>
    isPanePickerEligible(option, snapshot),
  );

  return (
    <div className="lens-new-pane u-stack">
      <div className="lens-new-pane-grid">
        {options.map((option) => {
          const Icon = option.Icon ?? ICONS[option.icon ?? ""] ?? MessageSquarePlus;
          const kind = option.open.surfaceId as SurfaceKind;
          const waitingForFolder =
            shellCwd.status === "pending" &&
            isLocalShellBinding(option.open.terminalBinding);
          return (
            <button
              key={option.id}
              type="button"
              className="lens-new-pane-card u-stack"
              data-testid={PICKER_TESTIDS[kind]}
              disabled={waitingForFolder}
              aria-busy={waitingForFolder || undefined}
              title={waitingForFolder ? LOCAL_SHELL_CWD_PENDING_REASON : undefined}
              onClick={() => {
                if (waitingForFolder) return;
                // props.paneId is the CONTRIBUTION id ("new_pane"); the layout
                // needs the surface instance id carried on the pane.
                // Every card converts the picker pane IN PLACE — the picker
                // lives on the rail, so what it opens stays on the rail.
                // (Main terminals still exist: plugin terminal.open — e.g. the
                // nexus Agent Brief — routes through PluginNavBridge/navigation.)
                layout.convertSurface(
                  sourcePaneId,
                  withLocalShellCwd(
                    panePickerOpenInput(option, snapshot),
                    shellCwd.status === "ready" ? shellCwd.cwd : null,
                  ),
                );
              }}
            >
              <Icon className="lens-new-pane-card-icon" />
              <span className="lens-new-pane-card-label">{option.title}</span>
              {waitingForFolder ? (
                <span className="lens-new-pane-card-hint">
                  {LOCAL_SHELL_CWD_PENDING_REASON}
                </span>
              ) : option.description ? (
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
