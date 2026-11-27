import { ChatTicketReferenceTarget, ReferenceRailAvailable } from "@/ui/features/references/ReferenceScope";
import { ReferenceOverlayRoot } from "@/ui/features/references/chips/referenceOverlay";
import { Minus, Square, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLensRuntime } from "@/runtime";
import { PluginNavBridge } from "@/plugin/registerManifestPlugins";
import { useChatPort } from "@/stores/session/sessions";
import { IconButton } from "@/ui/design/primitives";
import {
  buildSurfaceContractFromInstance,
  DEFAULT_HEADER_CHROME,
} from "@/ui/workbench/contracts";
import {
  createPaneInputForContribution,
  createDefaultLayout,
  defaultPaneIdForContribution,
  getPaneContribution,
  isChatPaneBinding,
  type ChatPaneBinding,
  type SurfaceAssociation,
  type SurfaceInstance,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { resolvePane } from "@/ui/workbench/routing/paneResolver";
import { surfaceKindForContribution } from "@/ui/workbench/surfaces/surfacePaneIds";
import { LayoutMaxProvider, LayoutStoreProvider } from "@/stores/workbench/layout";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { NavigationProvider } from "@/stores/workbench/navigation/NavigationProvider";
import { fireUserAction, surfaceUserActionError } from "@/stores/userActions";
import { SurfaceTitleBar } from "@/ui/workbench/layout/SurfaceTitleBar";
import { useSurfaceInstanceStateContract } from "@/stores/workbench/engine";
import { parseNativeSurfaceStateFragment } from "@/ui/workbench/contracts/nativeSurfaceState";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { SurfaceMark } from "@/ui/workbench/frame/SurfaceMark";

export function NativePaneWindow() {
  const [handoff] = useState(() => {
    try {
      return { transfer: parseNativeSurfaceStateFragment(window.location.hash), error: null };
    } catch (error) {
      return { transfer: undefined, error: error instanceof Error ? error : new Error(String(error)) };
    }
  });
  // A transfer is startup-only, not URL history or application persistence.
  // Remove after initialization (not inside it, which StrictMode may repeat).
  useLayoutEffect(() => {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    if (!hash.has("surfaceState")) return;
    hash.delete("surfaceState");
    const suffix = hash.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${suffix ? `#${suffix}` : ""}`);
  }, []);
  useEffect(() => {
    if (handoff.error) surfaceUserActionError(handoff.error, {
      area: "native-window",
      action: "restore-surface-state",
      message: "Could not restore detached window state.",
    });
  }, [handoff.error]);
  const search = new URLSearchParams(window.location.search);
  const paneId = search.get("pane") || "context_explorer";
  const title =
    search.get("title") || getPaneContribution(paneId)?.title || "Lens";
  const sessionId = search.get("session") || undefined;
  const chatBinding = parseNativePaneChatBinding(search.get("chatBinding"));

  // Adopt the threaded session as THIS window's active session. Scaffold-backed
  // surfaces (explorer / shell / notes) resolve their data by the window's
  // current session (useCurrentSessionId) + a default scaffoldKey, so without
  // this a detached explorer keys an empty session and shows no files. ChatSurface
  // already self-selects, so this is the fix for the non-chat surfaces.
  const chat = useChatPort();
  const selectSessionRef = useRef(chat.selectSession);
  selectSessionRef.current = chat.selectSession;
  useEffect(() => {
    if (sessionId) void selectSessionRef.current(sessionId);
  }, [sessionId]);

  const pane = createNativePane(
    paneId,
    title,
    sessionId,
    chatBinding,
    parseNativePaneParams(search.get("params")),
    parseNativePaneAssociations(search.get("assoc")),
  );
  if (handoff.transfer) pane.surfaceId = handoff.transfer.surfaceId;
  const surface = createNativeSurface(pane, paneId);
  let nextId = 0;
  const initialLayout = createDefaultLayout(() => `native-initial-${++nextId}`);
  const regionId = surface.regionAffinity;
  const previousId = initialLayout.regions[regionId].activeSurfaceId;
  if (previousId) delete initialLayout.surfaces[previousId];
  initialLayout.surfaces[surface.id] = surface;
  initialLayout.regions[regionId] = {
    ...initialLayout.regions[regionId],
    mode: "open",
    tree: { type: "leaf", id: "native-pane-leaf", surfaceId: surface.id },
    activeSurfaceId: surface.id,
  };
  initialLayout.activeRegionId = regionId;
  initialLayout.activeSurfaceId = surface.id;

  if (handoff.error) return <main role="alert">Could not restore detached window state: {handoff.error.message}</main>;

  const shell = (
    <div className="lens-app-shell">
      <SurfaceTitleBar
        as="div"
        className="lens-shell-pane-titlebar"
        data-tauri-drag-region
        titleAs="div"
        titleClassName="lens-shell-pane-title u-min-w-0 u-flex-1 u-truncate"
        titleContent={title}
        titleText={title}
        titleProps={{ "data-tauri-drag-region": true }}
        actionsClassName="u-row u-shrink-0"
        actions={
          <>
            <WindowButton command="minimize" title="Minimize">
              <Minus className="lens-shell-glyph-sm" />
            </WindowButton>
            <WindowButton command="maximize" title="Maximize">
              <Square className="lens-shell-glyph-xs" />
            </WindowButton>
            <WindowButton command="close" title="Close">
              <X className="lens-shell-glyph-sm" />
            </WindowButton>
          </>
        }
      />
      <main className="lens-shell-pane-main u-min-h-0 u-flex-1">
        <NativePaneContent pane={pane} surface={surface} />
      </main>
    </div>
  );

  // The detached surface is a real workbench surface: ChatSurface and several
  // others need the WorkbenchShell provider stack (Navigation/Layout/Settings).
  // Mount ISOLATED copies here — LayoutStore/LayoutMax run `ephemeral`, so this
  // window never reads or writes the main window's persisted layout or the
  // backend session-layout. Settings is read-only-safe (idempotent write-back).
  return (
    <LayoutStoreProvider ephemeral initialLayout={initialLayout} initialSurfaceState={handoff.transfer}>
      <LayoutMaxProvider ephemeral>
        <SettingsProvider>
          <NavigationProvider>
            <PluginNavBridge />
            <ReferenceRailAvailable.Provider value={false}>
            <ChatTicketReferenceTarget.Provider value="popup">
              {shell}
              <ReferenceOverlayRoot />
            </ChatTicketReferenceTarget.Provider>
            </ReferenceRailAvailable.Provider>
          </NavigationProvider>
        </SettingsProvider>
      </LayoutMaxProvider>
    </LayoutStoreProvider>
  );
}

function NativePaneContent({ pane, surface }: { pane: WorkbenchPane; surface: SurfaceInstance }) {
  const instanceState = useSurfaceInstanceStateContract(surface.id);
  const contract = buildSurfaceContractFromInstance({
    surface,
    active: true,
    frame: "native",
    header: DEFAULT_HEADER_CHROME,
    instanceState,
  });
  // The same frame as every placement: the surface's identity and its own
  // items; no general controls (the window's own bar closes it).
  return (
    <SurfaceFrame
      frameKey={surface.id}
      placement="window"
      title={surface.title}
      defaultMark={<SurfaceMark surface={surface} />}
      policy={() => ({ placement: "window", title: surface.title, handlers: {} })}
      data-surface-id={surface.id}
    >
      {resolvePane(pane, undefined, contract)}
    </SurfaceFrame>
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
      onClick={() =>
        fireUserAction(() => runtime.windows.runNativeWindowCommand(command), {
          action: `window-${command}`,
          area: "native-window",
          details: { command, frame: "native-pane" },
          message: `Could not ${command} window.`,
        })
      }
      size="icon-sm"
      title={title}
      variant="ghost"
    >
      {children}
    </IconButton>
  );
}

/** Parse an `extension:<extensionId>:<surfaceId>` pane id. Extension panes
 *  never live in the static contribution registry — they resolve through the
 *  extension resolver, which matches on the pane's kind + extension fields,
 *  so the reconstructed pane must carry them or the window renders
 *  "Unknown pane". */
function parseExtensionPaneId(
  paneId: string,
): { extensionId: string; extensionSurfaceId: string } | null {
  if (!paneId.startsWith("extension:")) return null;
  const rest = paneId.slice("extension:".length);
  const sep = rest.lastIndexOf(":");
  if (sep <= 0 || sep === rest.length - 1) return null;
  return {
    extensionId: rest.slice(0, sep),
    extensionSurfaceId: rest.slice(sep + 1),
  };
}

function createNativePane(
  paneId: string,
  title: string,
  sessionId: string | undefined,
  chatBinding: ChatPaneBinding | undefined,
  urlParams: Record<string, unknown> | undefined,
  urlAssociations: readonly SurfaceAssociation[] | undefined,
): WorkbenchPane {
  const extension = parseExtensionPaneId(paneId);
  if (extension) {
    return {
      active: true,
      chrome: "floating",
      componentId: paneId,
      id: defaultPaneIdForContribution(paneId),
      kind: "extension",
      extensionId: extension.extensionId,
      extensionSurfaceId: extension.extensionSurfaceId,
      ...(urlParams !== undefined ? { params: urlParams } : {}),
      slot: "right",
      title,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(chatBinding !== undefined ? { chatBinding } : {}),
      ...(urlAssociations !== undefined
        ? { associations: [...urlAssociations] }
        : {}),
    };
  }
  const input = createPaneInputForContribution(paneId);
  const params =
    input?.params || urlParams ? { ...input?.params, ...urlParams } : undefined;
  // The detached surface's own associations (its `{type:"scaffold",...}` link)
  // win over the contribution default — they carry the stable (scaffoldKey,
  // sessionId) the window's scaffold store must re-subscribe to, so the detached
  // file_manager / shell / notes surface shows the same data.
  const associations = urlAssociations ?? input?.associations;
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
    ...(chatBinding !== undefined ? { chatBinding } : {}),
    ...(associations !== undefined ? { associations: [...associations] } : {}),
  };
}

function parseNativePaneChatBinding(
  raw: string | null,
): ChatPaneBinding | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isChatPaneBinding(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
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

/** Decode the surface associations threaded through the URL (`&assoc=<json>`) —
 *  the scaffold link that lets the detached surface re-bind to its data. */
function parseNativePaneAssociations(
  raw: string | null,
): readonly SurfaceAssociation[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? (parsed as SurfaceAssociation[])
      : undefined;
  } catch {
    return undefined;
  }
}

function createNativeSurface(
  pane: WorkbenchPane,
  contributionId: string,
): SurfaceInstance {
  const kind = surfaceKindForContribution(contributionId) ??
    (pane.kind === "extension" ? "extension" : "page");
  return {
    id: pane.surfaceId ?? pane.id,
    kind,
    title: pane.title,
    closePolicy: pane.closable === false ? "locked" : "close-leaf",
    regionAffinity: pane.slot,
    ...(pane.sessionId !== undefined ? { sessionId: pane.sessionId } : {}),
    ...(pane.chatBinding !== undefined ? { chatBinding: pane.chatBinding } : {}),
    ...(pane.associations !== undefined ? { associations: pane.associations } : {}),
    ...(pane.extensionId !== undefined ? { extensionId: pane.extensionId } : {}),
    ...(pane.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: pane.extensionSurfaceId }
      : {}),
    ...(kind === "page"
      ? { params: { ...pane.params, contributionId } }
      : pane.params !== undefined ? { params: pane.params } : {}),
  };
}
