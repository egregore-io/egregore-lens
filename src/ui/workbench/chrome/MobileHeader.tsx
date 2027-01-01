import { useLayoutEffect, useRef, useState } from "react";
import { comesAsPage } from "@/ui/design/motion/movement";
import { ArrowLeft, Ellipsis, Folder, Monitor, PanelsTopLeft } from "lucide-react";
import { PhonePill, PhoneSign, PhoneSigns } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { PhonePlace, usePhoneLargeTitle } from "@/ui/workbench/frame/phonePlaces";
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

/** The page one goes to comes from the right, the one one returns to from the left. */
function usePageMovement(visibleId: string | null) {
  const trail = useRef<string[]>([]);
  useLayoutEffect(() => {
    if (!visibleId) return;
    const been = trail.current;
    const before = been.length;
    const back = been.at(-2) === visibleId;
    if (back) been.pop();
    else if (been.at(-1) !== visibleId) been.push(visibleId);
    if (been.length > 40) been.shift();
    if (!before || been.length === before) return;
    comesAsPage(document.querySelector<HTMLElement>(".lens-tile-slot[data-current-pane] > .lens-surface-frame > .lens-surface-frame-body"), back);
  }, [visibleId]);
}

export function MobileHeader() {
  const layout = useLayoutPort();
  const { state } = layout;
  const { main, right, left, bottom } = state.regions;
  const rail = useRailShell();
  const nav = useNavigation();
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
  const large = usePhoneLargeTitle(visibleId);
  const identity = header?.identity;
  const items = header?.items ?? [];
  const badge = items.find(item => item.tab && item.icon);
  const phoneItems = items.filter(item => item.phone && item.content !== undefined);
  const marks = phoneItems.length > 0 ? (
    <span className="lens-phone-marks">
      {phoneItems.map(item => <span key={item.id} data-phone-item={item.id}>{item.content}</span>)}
    </span>
  ) : null;
  const actions = items.filter(item => typeof item.onSelect === "function");
  const inspect = brief && visibleId === brief.surfaceId ? brief : null;
  const title = identity?.title || visible?.title || "Lens";
  const agent = !identity?.leading ? identity?.phoneAgent : undefined;
  const [sheet, setSheet] = useState<{ shows: "more" | "tabs"; from?: Element } | null>(null);
  const [stopping, setStopping] = useState(false);
  const close = () => { setSheet(null); setStopping(false); };
  // What was asked for one page is never answered on another.
  useLayoutEffect(close, [visibleId]);
  usePhonePreview(sheet !== null, close);

  function show(id: string) {
    close();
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
  usePageMovement(visibleId);
  usePhonePreview(!!drawer, closePhoneFilesDrawer);

  const back = nav.canGoBack ? nav.back
    : rail.peek ? closeRailPeek
    : (floating || bottomPage) && main.activeSurfaceId ? () => show(main.activeSurfaceId!)
    : side ? requestNarrowRightRailHide
    : null;
  // A page with signs of its own keeps "..." only for what they do not hold.
  const more = !agent && (!large?.signs || items.some(item => !item.tab && !item.phone));
  const then = (run: () => void) => () => { close(); run(); };
  return (
    <header className="lens-phone-head" data-agent-head={agent ? "" : undefined} data-narrow-rail-control="">
      {back ? <PhoneSign label="Back" onClick={back}><ArrowLeft /></PhoneSign>
        : <PhoneSign label="Show navigation" onClick={() => {
          if (left.mode !== "open") layout.openRegion("left");
          setRailShellMode("expanded");
        }}><img alt="" src="/lens/lens-mobile-512.png" /></PhoneSign>}
      {identity?.leading && <span className="lens-phone-leading lens-phone-part">{identity.leading}</span>}
      <span className="lens-phone-name" data-rests={large && !large.away ? "" : undefined}>
        {agent && visibleId && identity ? <PhoneAgentTitle key={JSON.stringify([visibleId, agent.key])}
          agent={agent} title={title} surfaceId={visibleId} identity={identity} items={header?.items}
          files={() => revealPhoneFiles(layout)} tabs={() => setSheet({ shows: "tabs" })}
          brief={inspect?.onPress} /> : <>
          {visibleId && !identity?.leading && (
            <PhoneTitleSlot surfaceId={visibleId} title={title} mark={identity?.mark} onBrief={inspect?.onPress} />
          )}
          <PhonePill className="lens-phone-identity" mark={identity?.mark} onClick={inspect?.onPress}
            aria-label={inspect ? "Agent brief: " + title : title}
            title={<>{title}{badge && <small title={badge.label}>{badge.icon}</small>}</>} />
        </>}
      </span>
      {marks}
      {(large?.signs || more) && <PhoneSigns>
        {large?.signs && visibleId && <PhonePlace name={`signs:${visibleId}`} className="lens-phone-place" />}
        {more && <PhoneSign bare label="More" aria-haspopup="dialog" aria-expanded={sheet?.shows === "more"}
          onClick={event => setSheet({ shows: "more", from: event.currentTarget.parentElement ?? undefined })}><Ellipsis /></PhoneSign>}
      </PhoneSigns>}
      {header?.phoneNeeds !== false && <PhonePlace name="needs" className="lens-phone-place" />}
      {sheet?.shows === "more" && (
        <PhoneSheet label={title} quiet from={sheet.from} onClose={close}>
          <div className="lens-phone-more">
            {stopping ? <>
              <p>Stop {title}?</p>
              <button type="button" className="lens-phone-sheet-primary" data-phone-stop-confirm-ok=""
                onClick={then(() => items.find(item => item.id === "stop-agent")?.onSelect?.())}>Confirm stop</button>
              <button type="button" className="lens-phone-sheet-cancel" onClick={() => setStopping(false)}>Cancel</button>
            </> : <>
              {actions.map(item => (
                <button type="button" key={item.id} className="lens-phone-tool" disabled={Boolean(item.disabled)}
                  title={item.disabled || undefined} aria-pressed={item.pressed} data-phone-overflow-item={item.id}
                  onClick={item.id === "stop-agent" ? () => setStopping(true) : then(() => item.onSelect?.())}>
                  {item.icon}{item.label}
                </button>
              ))}
              {visibleId && <PhonePlace name={`tools:${visibleId}`} className="lens-phone-tools-place" />}
              <button type="button" className="lens-phone-tool" onClick={then(() => revealPhoneFiles(layout))}><Folder />Files</button>
              <button type="button" className="lens-phone-tool" onClick={() => setSheet({ shows: "tabs" })}><PanelsTopLeft />Open tabs</button>
              {nodePicker && <button type="button" className="lens-phone-tool"
                onClick={then(() => nodePicker.postMessage("switch"))}><Monitor />Switch computer</button>}
              <PhoneNotificationOptIn />
            </>}
          </div>
        </PhoneSheet>
      )}
      {sheet?.shows === "tabs" && (
        <PhoneSheet label="Open tabs" onClose={close}>
          <div className="lens-phone-tabs">
            {Object.values(state.surfaces).map(surface => {
              const display = surfaceForDisplay(surface);
              return (
                <button type="button" key={surface.id} className="lens-phone-tool"
                  aria-current={surface.id === visibleId ? "page" : undefined}
                  onClick={() => show(surface.id)}>{display.title?.trim() || surfaceFallbackTitle(display)}</button>
              );
            })}
          </div>
        </PhoneSheet>
      )}
    </header>
  );
}
