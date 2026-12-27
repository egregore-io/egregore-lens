import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Ellipsis, Folder, PanelsTopLeft, X } from "lucide-react";
import { PhoneTitleSlot } from "@/ui/workbench/frame/phoneTitleSlot";
import { PhoneAgentTitle } from "./PhoneAgentTitle";
import { usePhonePage, usePhonePreview } from "@/lib/phoneHistory";
import { closePhoneFilesDrawer, usePhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { useLayoutPort } from "@/stores/workbench/layout";
import { notifySurfaceOpenRequested } from "@/stores/workbench/layout/surfaceReveal";
import { requestNarrowRightRailHide, useNarrowRightRailStashed } from "@/stores/workbench/layout/narrowRightRail";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { closeRailPeek, setRailShellMode, useRailShell } from "@/stores/workbench/railShell";
import { useSurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { findSurfaceRegion, type SurfaceInstance } from "@/ui/workbench/protocol";
import { revealPhoneFiles } from "@/ui/workbench/routing/openWorkspaceFilesPane";
import { useBriefButtonSeat } from "./WorkbenchTileRowExtras";
import { surfaceForDisplay } from "@/ui/workbench/surfaces/surfaceForDisplay";
import { PhoneNotificationOptIn } from "@/ui/features/notifications/phoneWebPush";

const SURFACE_KIND_LABELS: Record<string, string> = {
  chat: "Chat",
  files: "Files",
  browser: "Browser",
  mockups: "Mock-ups",
  context: "Context",
  shell: "Shell",
  terminal: "Terminal",
  logs: "Logs",
  events: "Events",
  "token-timeline": "Usage timeline",
  "tool-detail": "Tool details",
  auxiliary: "Conversation",
  settings: "Settings",
  extension: "Workspace",
  picker: "New tab",
  page: "Page",
};

const EXTENSION_SURFACE_LABELS: Record<string, string> = {
  "action-board": "Action Board",
  "project-action-board": "Action Board",
  "projects-dashboard": "Projects",
  "project-wiki": "Nerve Center",
  "project-document": "Page",
  "nexus-conversation": "Chat",
  "nexus-agent-brief": "Agent details",
  "nexus-thread-brief": "Thread details",
};

const PAGE_CONTRIBUTION_LABELS: Record<string, string> = {
  workspace: "Workspace",
  profiles: "Profiles",
  agents: "Agents",
  extensions: "Plugins",
  settings: "Settings",
  chat: "Chat",
  session_brief: "Session details",
};

export function surfaceFallbackTitle(surface: Pick<SurfaceInstance, "kind" | "extensionSurfaceId" | "params">): string {
  if (surface.kind === "extension" && surface.extensionSurfaceId) {
    const extLabel = EXTENSION_SURFACE_LABELS[surface.extensionSurfaceId];
    if (extLabel) return extLabel;
  }
  if (surface.kind === "page") {
    const contributionId = typeof surface.params?.contributionId === "string" ? surface.params.contributionId : "";
    const pageLabel = PAGE_CONTRIBUTION_LABELS[contributionId];
    if (pageLabel) return pageLabel;
  }
  return SURFACE_KIND_LABELS[surface.kind] ?? "Tab";
}

export function MobileHeader() {
  const layout = useLayoutPort();
  const { state } = layout;
  const { main, right, left, bottom } = state.regions;
  const rail = useRailShell();
  const nav = useNavigation();
  const dialog = useRef<HTMLDialogElement>(null);
  const nodePicker = (window as Window & { lensNode?: { postMessage(message: string): void } }).lensNode;
  const brief = useBriefButtonSeat();
  const stashed = useNarrowRightRailStashed();
  const drawer = usePhoneFilesDrawer();
  const side = !drawer && !stashed && right.mode === "open" && right.tree != null;
  const floating = state.floating.find(o => o.ref.surfaceId === state.activeSurfaceId);
  const bottomPage = bottom.mode === "open" && bottom.activeSurfaceId === state.activeSurfaceId;
  const visibleId = floating?.ref.surfaceId ?? (bottomPage ? bottom : side ? right : main).activeSurfaceId;
  const visible = visibleId ? surfaceForDisplay(state.surfaces[visibleId]) : null;
  const header = useSurfaceHeaderDeclaration(visibleId);
  const identity = header?.identity;
  const badge = header?.items?.find(item => item.tab && item.icon);
  const phoneItems = !rail.peek
    ? (header?.items ?? []).filter(item => item.phone && item.content !== undefined)
    : [];
  const phoneMarks = phoneItems.length > 0 ? (
    <span className="lens-phone-marks">
      {phoneItems.map(item => <span key={item.id} data-phone-item={item.id}>{item.content}</span>)}
    </span>
  ) : null;
  const overflowItems = !rail.peek
    ? (header?.items ?? []).filter(
        item => item.fold === "always" && typeof item.onSelect === "function",
      )
    : [];
  const inspect = brief && visibleId === brief.surfaceId && !rail.peek ? brief : null;
  const title = identity?.title || visible?.title || "Lens";
  // Reveal the existing surface row rather than mounting a second Shell or
  // Inbox. Those controls own their portals and require the actual gesture.
  const agent = !rail.peek && !identity?.leading ? identity?.phoneAgent : undefined;
  const hasTools = !agent && !!visibleId && !rail.peek && !identity?.leading
    && header?.items?.some(item => item.id === "chat-tools");
  const [toolsFor, setToolsFor] = useState("");
  const [confirmStop, setConfirmStop] = useState<(() => void) | null>(null);
  const toolsOpen = hasTools && toolsFor === visibleId;
  useLayoutEffect(() => {
    if (toolsFor && toolsFor !== visibleId) setToolsFor("");
    setConfirmStop(null);
  }, [toolsFor, visibleId]);
  usePhonePage("chat-tools", toolsOpen ? toolsFor : "", setToolsFor);

  function show(id: string) {
    dialog.current?.close();
    closeRailPeek();
    const overlay = state.floating.find(o => o.ref.surfaceId === id);
    if (state.maximized && state.maximized.surfaceId !== id) layout.restoreMaximizedSurface();
    const region = findSurfaceRegion(state, id);
    if (region !== "right") requestNarrowRightRailHide();
    if (overlay) layout.focusFloatingSurface(overlay.id);
    else if (region) {
      if (region !== "main" && state.regions[region].mode !== "open") layout.restoreRegion(region);
      layout.focusSurface(id);
      notifySurfaceOpenRequested({ surfaceId: id });
    }
  }

  usePhonePage("surface", visibleId ?? "", show);
  usePhonePreview(!!drawer, closePhoneFilesDrawer);

  const back = nav.canGoBack ? nav.back
    : rail.peek ? closeRailPeek
    : (floating || bottomPage) && main.activeSurfaceId ? () => show(main.activeSurfaceId!)
    : side ? requestNarrowRightRailHide
    : null;
  return (
    <header className="lens-phone-head" data-agent-head={agent ? "" : undefined}
      data-narrow-rail-control="" data-chat-tools={agent ? "closed" : hasTools ? (toolsOpen ? "open" : "closed") : undefined}>
      <button aria-label={back ? "Back" : "Show navigation"} onClick={back ?? (() => {
        if (left.mode !== "open") layout.openRegion("left");
        setRailShellMode("expanded");
      })}>{back ? <ArrowLeft /> : <img alt="Lens" width={32} height={32} src="/lens/lens-mobile-512.png" />}</button>
      {agent && visibleId && identity ? <PhoneAgentTitle key={JSON.stringify([visibleId, agent.key])}
        agent={agent} title={title} surfaceId={visibleId} identity={identity} items={header?.items}
        files={() => revealPhoneFiles(layout)} tabs={() => dialog.current?.showModal()}
        brief={inspect?.onPress} forward={nav.canGoForward ? nav.forward : undefined}
        marks={phoneMarks} /> : <>
      {nav.canGoForward && <button aria-label="Forward" onClick={nav.forward}><ArrowRight /></button>}
      {visibleId && !rail.peek && !identity?.leading && (
        <PhoneTitleSlot surfaceId={visibleId} title={title} mark={identity?.mark} onBrief={inspect?.onPress} />
      )}
      <button className="lens-phone-identity" disabled={!inspect}
        aria-label={inspect ? "Agent brief: " + title : title} onClick={inspect?.onPress}>
        {!rail.peek && identity?.mark && <span aria-hidden="true">{identity.mark}</span>}
        <strong>{title}</strong>
        {!rail.peek && badge && <small title={badge.label}>{badge.icon}</small>}
      </button>
      {phoneMarks}
      {toolsOpen ? (
        <button aria-label="Open tabs" onClick={() => dialog.current?.showModal()}><PanelsTopLeft /></button>
      ) : (
        <button aria-label="Open files" onClick={() => revealPhoneFiles(layout)}><Folder /></button>
      )}
      {hasTools ? (
        <button aria-label="Chat tools" aria-expanded={toolsOpen}
          onClick={() => toolsOpen && nav.canGoBack ? nav.back() : setToolsFor(toolsOpen ? "" : visibleId)}>
          {toolsOpen ? <X /> : <Ellipsis />}
        </button>
      ) : (
        <button aria-label="Open tabs" onClick={() => dialog.current?.showModal()}><Ellipsis /></button>
      )}
      </>}
      <dialog
        ref={dialog}
        aria-label="Open tabs"
        className="lens-dialog-frame lens-phone-tabs"
        onClose={() => setConfirmStop(null)}
      >
        <div className="lens-dialog-frame-head">
          <h2>Open tabs</h2>
          <button
            className="lens-button lens-dialog-frame-close"
            aria-label="Close tabs"
            onClick={() => {
              setConfirmStop(null);
              dialog.current?.close();
            }}
          >
            <X />
          </button>
        </div>
        {confirmStop ? (
          <div className="lens-dialog-frame-foot lens-phone-confirm" data-phone-stop-confirm="">
            <p>Stop {title}?</p>
            <button type="button" className="lens-button" onClick={() => setConfirmStop(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="lens-button"
              data-lens-variant="destructive"
              data-phone-stop-confirm-ok=""
              onClick={() => {
                const run = confirmStop;
                setConfirmStop(null);
                dialog.current?.close();
                run();
              }}
            >
              Confirm stop
            </button>
          </div>
        ) : (
          <>
            {!agent && overflowItems.length > 0 && (
              <>
                {overflowItems.map(item => (
                  <button
                    key={item.id}
                    disabled={Boolean(item.disabled)}
                    data-phone-overflow-item={item.id}
                    onClick={() => {
                      if (item.id === "stop-agent") {
                        setConfirmStop(() => () => item.onSelect?.());
                        return;
                      }
                      dialog.current?.close();
                      item.onSelect?.();
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </>
            )}
            {nodePicker && <button onClick={() => {
              dialog.current?.close();
              nodePicker.postMessage("switch");
            }}>Switch computer</button>}
            {Object.values(state.surfaces).map(surface => {
              const display = surfaceForDisplay(surface);
              return (
                <button key={surface.id} aria-current={surface.id === visibleId ? "page" : undefined}
                  onClick={() => show(surface.id)}>{display.title?.trim() || surfaceFallbackTitle(display)}</button>
              );
            })}
            <PhoneNotificationOptIn />
          </>
        )}
      </dialog>
    </header>
  );
}
