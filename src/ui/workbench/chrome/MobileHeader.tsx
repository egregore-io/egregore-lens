import { useRef } from "react";
import { ArrowLeft, ArrowRight, Folder, PanelsTopLeft, X } from "lucide-react";
import { usePhonePage } from "@/lib/phoneHistory";
import { closePhoneFilesDrawer, reopenPhoneFilesDrawer, usePhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { useLayoutPort } from "@/stores/workbench/layout";
import { notifySurfaceOpenRequested } from "@/stores/workbench/layout/surfaceReveal";
import { requestNarrowRightRailHide, useNarrowRightRailStashed } from "@/stores/workbench/layout/narrowRightRail";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { closeRailPeek, setRailShellMode, useRailShell } from "@/stores/workbench/railShell";
import { useSurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { findSurfaceRegion } from "@/ui/workbench/protocol";
import { revealPhoneFiles } from "@/ui/workbench/routing/openWorkspaceFilesPane";
import { useBriefButtonSeat } from "./WorkbenchTileRowExtras";

export function MobileHeader() {
  const layout = useLayoutPort();
  const { state } = layout;
  const { main, right, left } = state.regions;
  const rail = useRailShell();
  const nav = useNavigation();
  const dialog = useRef<HTMLDialogElement>(null);
  const brief = useBriefButtonSeat();
  const stashed = useNarrowRightRailStashed();
  const drawer = usePhoneFilesDrawer();
  const side = !drawer && !stashed && right.mode === "open" && right.tree != null;
  const floating = state.floating.find(o => o.ref.surfaceId === state.activeSurfaceId);
  const visibleId = floating?.ref.surfaceId ?? (side ? right : main).activeSurfaceId;
  const visible = visibleId ? state.surfaces[visibleId] : null;
  const header = useSurfaceHeaderDeclaration(visibleId);
  const identity = header?.identity;
  const badge = header?.items?.find(item => item.tab && item.icon);
  const inspect = brief && visibleId === brief.surfaceId && !rail.peek ? brief : null;
  const title = rail.peek ? "Workspace" : identity?.title || visible?.title || "Lens";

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
  usePhonePage("drawer", drawer ?? "", id => {
    if (id) reopenPhoneFilesDrawer(layout, id);
    else closePhoneFilesDrawer();
  });

  const back = nav.canGoBack ? nav.back
    : rail.peek ? closeRailPeek
    : floating && main.activeSurfaceId ? () => show(main.activeSurfaceId!)
    : side ? requestNarrowRightRailHide
    : null;
  return (
    <header className="lens-phone-head" data-narrow-rail-control="">
      <button aria-label={back ? "Back" : "Show navigation"} onClick={back ?? (() => {
        if (left.mode !== "open") layout.openRegion("left");
        setRailShellMode("expanded");
      })}>{back ? <ArrowLeft /> : <img alt="Lens" width={32} height={32} src="/lens/lens-mobile-512.png" />}</button>
      {nav.canGoForward && <button aria-label="Forward" onClick={nav.forward}><ArrowRight /></button>}
      <button className="lens-phone-identity" disabled={!inspect}
        aria-label={inspect ? "Agent brief: " + title : title} onClick={inspect?.onPress}>
        {!rail.peek && identity?.mark && <span aria-hidden="true">{identity.mark}</span>}
        <strong>{title}</strong>
        {!rail.peek && badge && <small title={badge.label}>{badge.icon}</small>}
      </button>
      <button aria-label="Open files" onClick={() => revealPhoneFiles(layout)}><Folder /></button>
      <button aria-label="Open tabs" onClick={() => dialog.current?.showModal()}><PanelsTopLeft /></button>
      <dialog ref={dialog} aria-label="Open tabs" className="lens-phone-tabs">
        <div>Open tabs<button aria-label="Close tabs" onClick={() => dialog.current?.close()}><X /></button></div>
        {Object.values(state.surfaces).map(surface => (
          <button key={surface.id} aria-current={surface.id === visibleId ? "page" : undefined}
            onClick={() => show(surface.id)}>{surface.title || surface.kind}</button>
        ))}
      </dialog>
    </header>
  );
}
