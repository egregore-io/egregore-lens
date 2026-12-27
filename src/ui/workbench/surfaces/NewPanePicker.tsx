import { useId, type ComponentType, type SVGProps } from "react";
import {
  FileDiff,
  FilePenLine,
  Globe,
  MessageSquarePlus,
  NotebookPen,
  ScrollText,
  SquareTerminal,
} from "lucide-react";
import {
  findSurfaceRegion,
  type PaneContributionRenderProps,
  type SurfaceKind,
} from "@/ui/workbench/protocol";
import {
  isPanePickerEligible,
  listPanePickerContributions,
  panePickerOpenInput,
} from "@/ui/workbench/protocol/panePickerContribution";
import type { PanePickerSnapshot } from "@/ui/workbench/protocol/panePickerContribution";
import { useLayoutPort } from "@/stores/workbench/layout";
import { requestNarrowRightRailHide } from "@/stores/workbench/layout/narrowRightRail";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { findWorkspaceFilesPane } from "@/ui/features/files/filesSurface";
import { openWorkspaceFilesPane, workspaceFilesSeatUnavailable } from "@/ui/workbench/routing/openWorkspaceFilesPane";
import { isLocalShellBinding, localShellsAvailable, withLocalShellCwd } from "@/ui/terminal/localShell";
import {
  LOCAL_SHELL_CWD_PENDING_REASON,
  useLocalShellCwdFor,
} from "@/ui/terminal/useLocalShellCwd";
import "./new-pane-picker.css";

// Blank-canvas surface opened by the side tab bar's "+": pick what this
// pane becomes. Every card maps to a REAL surface kind — no dead options
// (Lens has no affordances that don't connect to capability).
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
  FilePenLine,
  Globe,
  MessageSquarePlus,
  NotebookPen,
  ScrollText,
  SquareTerminal,
};

export function NewPanePicker(props: PaneContributionRenderProps) {
  const layout = useLayoutPort();
  const navigation = useNavigationOptional();
  const hintPrefix = useId();
  // the Terminal card's local shell starts in the active project's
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
    isPanePickerEligible(option, snapshot) &&
    (localShellsAvailable() || !isLocalShellBinding(option.open.terminalBinding)),
  );

  return (
    <div className="lens-new-pane u-stack">
      <div className="lens-new-pane-grid">
        {options.map((option) => {
          const Icon = option.Icon ?? ICONS[option.icon ?? ""] ?? MessageSquarePlus;
          const kind = option.open.surfaceId as SurfaceKind;
          const centerEditor = option.id === "core.editor-center";
          const unavailable = centerEditor && !navigation
            ? "The center is unavailable"
            : centerEditor
              ? workspaceFilesSeatUnavailable(layout.state, "main")
              : undefined;
          const waitingForFolder =
            shellCwd.status === "pending" &&
            isLocalShellBinding(option.open.terminalBinding);
          const hint = waitingForFolder ? LOCAL_SHELL_CWD_PENDING_REASON : unavailable ?? option.description;
          const hintId = `${hintPrefix}-${option.id}`;
          return (
            <button
              key={option.id}
              type="button"
              className="lens-new-pane-card u-stack"
              data-testid={centerEditor ? "newpane-editor-center" : PICKER_TESTIDS[kind]}
              disabled={waitingForFolder || Boolean(unavailable)}
              aria-label={option.title}
              aria-describedby={hint ? hintId : undefined}
              aria-busy={waitingForFolder || undefined}
              title={waitingForFolder ? LOCAL_SHELL_CWD_PENDING_REASON : unavailable}
              onClick={() => {
                if (waitingForFolder || unavailable) return;
                // props.paneId is the CONTRIBUTION id ("new_pane"); the layout
                // needs the surface instance id carried on the pane.
                const input = panePickerOpenInput(option, snapshot);
                if (centerEditor) {
                  navigation?.to({
                    kind: "files",
                    ...(input.contextScopeBinding ? { contextScopeBinding: input.contextScopeBinding } : {}),
                  });
                  const layoutAfter = layout.getState?.() ?? layout.state;
                  const editor = findWorkspaceFilesPane(layoutAfter, "main");
                  if (editor && findSurfaceRegion(layoutAfter, editor.surface.id) === "main") {
                    layout.closeSurface(sourcePaneId);
                    if (layout.getState) {
                      const editorId = editor.surface.id;
                      const railAfter = layout.getState().regions.right.activeSurfaceId;
                      // After closing the picker, the narrow overlay may be
                      // showing another rail tab. Hide that overlay without
                      // closing the tab, once its post-convert key is mounted.
                      window.requestAnimationFrame(() => {
                        const latest = layout.getState!();
                        if (latest.activeSurfaceId === editorId && latest.regions.right.activeSurfaceId === railAfter) {
                          requestNarrowRightRailHide();
                        }
                      });
                    }
                  }
                  return;
                }
                if (option.id === "core.files") {
                  // One Files rail element (files-v5a): it opens on
                  // All files; an open file is a sub-tab of the same pane.
                  openWorkspaceFilesPane(layout, {
                    pickerId: sourcePaneId,
                    input,
                    mode: "browse",
                  });
                  return;
                }
                // Other entries convert the picker in place in its rail.
                layout.convertSurface(
                  sourcePaneId,
                  withLocalShellCwd(
                    input,
                    shellCwd.status === "ready" ? shellCwd.cwd : null,
                  ),
                );
              }}
            >
              <Icon className="lens-new-pane-card-icon" />
              <span className="lens-new-pane-card-label">{option.title}</span>
              {hint ? (
                <span className="lens-new-pane-card-hint" id={hintId}>{hint}</span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
