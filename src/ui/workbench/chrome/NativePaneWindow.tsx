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
import { LayoutMaxProvider, LayoutStoreProvider } from "@/stores/workbench/layout";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { NavigationProvider } from "@/stores/workbench/navigation/NavigationProvider";

export function NativePaneWindow() {
  const search = new URLSearchParams(window.location.search);
  const paneId = search.get("pane") || "context_explorer";
  const title =
    search.get("title") || getPaneContribution(paneId)?.title || "Lens";
  const sessionId = search.get("session") || undefined;
  const pane = createNativePane(
    paneId,
    title,
    sessionId,
    parseNativePaneParams(search.get("params")),
  );
  const contract = buildSurfaceContractFromInstance({
    surface: createNativeSurface(pane, paneId),
    active: true,
    frame: "native",
    header: DEFAULT_HEADER_CHROME,
  });

  const shell = (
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

  // The detached surface is a real workbench surface: ChatSurface and several
  // others need the WorkbenchShell provider stack (Navigation/Layout/Settings).
  // Mount ISOLATED copies here — LayoutStore/LayoutMax run `ephemeral`, so this
  // window never reads or writes the main window's persisted layout or the
  // backend session-layout. Settings is read-only-safe (idempotent write-back).
  return (
    <LayoutStoreProvider ephemeral>
      <LayoutMaxProvider ephemeral>
        <SettingsProvider>
          <NavigationProvider>{shell}</NavigationProvider>
        </SettingsProvider>
      </LayoutMaxProvider>
    </LayoutStoreProvider>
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

function createNativePane(
  paneId: string,
  title: string,
  sessionId: string | undefined,
  urlParams: Record<string, unknown> | undefined,
): WorkbenchPane {
  const input = createPaneInputForContribution(paneId);
  const params =
    input?.params || urlParams ? { ...input?.params, ...urlParams } : undefined;
  return {
    active: true,
    chrome: "floating",
    componentId: paneId,
    id: input?.id ?? defaultPaneIdForContribution(paneId),
    kind: input?.kind ?? "tool-detail",
    ...(params !== undefined ? { params } : {}),
    pinned: input?.pinned,
    slot: input?.slot ?? "right",
    title,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(input?.associations !== undefined
      ? { associations: input.associations }
      : {}),
  };
}

/** Decode the surface params threaded through the window URL (`&params=<json>`). */
function parseNativePaneParams(
  raw: string | null,
): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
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
    ...(pane.extensionId !== undefined ? { extensionId: pane.extensionId } : {}),
    ...(pane.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: pane.extensionSurfaceId }
      : {}),
    ...(pane.params !== undefined ? { params: pane.params } : {}),
  };
}
