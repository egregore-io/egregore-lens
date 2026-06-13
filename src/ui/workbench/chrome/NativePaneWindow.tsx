import { Minus, Square, X } from "lucide-react";
import type { ReactNode } from "react";
import { useLensRuntime } from "@/runtime";
import { IconButton } from "@/ui/design/primitives";
import {
  buildSurfaceContractFromInstance,
  DEFAULT_HEADER_CHROME,
} from "@/ui/workbench/contracts";
import {
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  getPaneContribution,
  type SurfaceInstance,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { resolvePane } from "@/ui/workbench/routing/paneResolver";
import { surfaceKindForContribution } from "@/ui/workbench/surfaces/surfacePaneIds";

export function NativePaneWindow() {
  const params = new URLSearchParams(window.location.search);
  const paneId = params.get("pane") || "context_explorer";
  const title = params.get("title") || getPaneContribution(paneId)?.title || "Lens";
  const pane = createNativePane(paneId, title);
  const contract = buildSurfaceContractFromInstance({
    surface: createNativeSurface(pane, paneId),
    ["active"]: true,
    frame: "native",
    header: DEFAULT_HEADER_CHROME,
  });

  return (
    <div className="lens-app-shell">
      <div className="lens-shell-pane-titlebar" data-tauri-drag-region>
        <div
          className="lens-shell-pane-title u-min-w-0 u-flex-1 u-truncate"
          data-tauri-drag-region
        >
          {title}
        </div>
        <div className="u-row u-shrink-0">
          <WindowButton command="minimize" title="Minimize">
            <Minus className="lens-shell-glyph-sm" />
          </WindowButton>
          <WindowButton command="maximize" title="Maximize">
            <Square className="lens-shell-glyph-xs" />
          </WindowButton>
          <WindowButton command="close" title="Close">
            <X className="lens-shell-glyph-sm" />
          </WindowButton>
        </div>
      </div>
      <main className="lens-shell-pane-main u-min-h-0 u-flex-1">
        {resolvePane(pane, undefined, contract)}
      </main>
    </div>
  );
}

function WindowButton({
  children,
  command,
  title,
}: {
  children: ReactNode;
  command: "minimize" | "maximize" | "close";
  title: string;
}) {
  const runtime = useLensRuntime();

  return (
    <IconButton
      aria-label={title}
      className="lens-shell-pane-window-button"
      onClick={() => void runtime.windows.runNativeWindowCommand(command)}
      size="icon-sm"
      title={title}
      variant="ghost"
    >
      {children}
    </IconButton>
  );
}

function createNativePane(paneId: string, title: string): WorkbenchPane {
  const input = createPaneInputForContribution(paneId);
  return {
    active: true,
    chrome: "floating",
    componentId: paneId,
    id: input?.id ?? defaultPaneIdForContribution(paneId),
    kind: input?.kind ?? "tool-detail",
    params: input?.params,
    pinned: input?.pinned,
    slot: input?.slot ?? "right",
    title,
    ...(input?.associations !== undefined
      ? { associations: input.associations }
      : {}),
    ...(input?.surfaceBinding !== undefined
      ? { surfaceBinding: input.surfaceBinding }
      : {}),
  };
}

function createNativeSurface(
  pane: WorkbenchPane,
  contributionId: string,
): SurfaceInstance {
  return {
    id: pane.surfaceId ?? pane.id,
    kind: surfaceKindForContribution(contributionId) ?? "tool-detail",
    title: pane.title,
    closePolicy: pane.closable === false ? "locked" : "close-leaf",
    regionAffinity: pane.slot,
    ...(pane.sessionId !== undefined ? { sessionId: pane.sessionId } : {}),
    ...(pane.associations !== undefined ? { associations: pane.associations } : {}),
    ...(pane.surfaceBinding !== undefined
      ? { surfaceBinding: pane.surfaceBinding }
      : {}),
    ...(pane.extensionId !== undefined ? { extensionId: pane.extensionId } : {}),
    ...(pane.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: pane.extensionSurfaceId }
      : {}),
    ...(pane.params !== undefined ? { params: pane.params } : {}),
  };
}
