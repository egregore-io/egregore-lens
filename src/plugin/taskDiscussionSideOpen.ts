import { notifyTicketRailOpened } from "./ticketOpenDoor";
import { useCallback } from "react";
import { TASK_DISCUSSION_RESOLVER_ID, taskDiscussionRefs } from "@/ports/extensions/taskDiscussionTarget";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { useLayoutPort, useLayoutPortOptional } from "@/stores/workbench/layout";
import { isSlotStateAllowed } from "@/stores/workbench/layout/viewSlotLocks";
import { isPhoneWorkbench } from "@/stores/workbench/layout/phoneFilesDrawer";
import { docksIntoWholeScreen } from "@/stores/workbench/layout/wholeScreenRail";
import type { SurfaceOpenInput } from "@/ui/workbench/protocol";
import { buildExtensionSurfaceOpenInputs } from "@/stores/extensions/extensionStore";
import { registerChatPaneBindingResolver } from "@/ui/workbench/protocol/chatPaneBinding";
import { findLeaf, findSurfaceRegion, isBesideWholeScreen, surfaceIdsInTree } from "@/ui/workbench/protocol/layoutReducer";
import { regionHasExclusiveOccupant } from "@/ui/workbench/protocol/surfaceCardinality";

/** C40 discussions have a durable message address but no runtime session. */
export function registerTaskDiscussionResolver() {
  return registerChatPaneBindingResolver({
    id: TASK_DISCUSSION_RESOLVER_ID,
    resolve(binding) {
      const refs = taskDiscussionRefs(binding.target);
      if (!refs) return null;
      // A task opened from a reference (no thread) is its own tab.
      return { binding, chatId: refs.threadRef ? `${refs.taskRef}/${refs.threadRef}` : refs.taskRef };
    },
  });
}

const ACTION_BOARD_EXTENSION_ID = "lens.action-board";
const ACTION_BOARD_TASK_SURFACE_ID = "action-board-task";

// Back on the phone must be able to focus the originating chat or ticket,
// not a replacement with the same tab position and no remaining draft.
function openPhoneTicket(layout: LayoutPort, input: SurfaceOpenInput) {
  if (!isPhoneWorkbench() || !layout.openTab) return false;
  if (layout.state.maximized) layout.restoreMaximizedSurface();
  const existing = input.surfaceId && layout.state.surfaces[input.surfaceId];
  if (existing && existing.regionAffinity !== "main") layout.moveSurface(existing.id, "main");
  layout.openTab(input, { target: "main", asTab: true });
  return true;
}

/** Ordinary ticket references use the default pane target. */
export function useOpenTaskTab(): (taskRef: string) => void {
  const layout = useLayoutPort();
  return useCallback((taskRef: string) => openTaskTab(layout, taskRef), [layout]);
}

/** The same door where a surface may have no layout (a test, a detached view): null there. */
export function useOpenTaskTabOptional(): ((taskRef: string) => void) | null {
  const layout = useLayoutPortOptional();
  const open = useCallback((taskRef: string) => { if (layout) openTaskTab(layout, taskRef); }, [layout]);
  return layout ? open : null;
}

function isExclusiveActionBoardDetail(
  surface: { extensionId?: string; extensionSurfaceId?: string; regionClaim?: string } | undefined,
): boolean {
  return Boolean(
    surface &&
    surface.extensionId === ACTION_BOARD_EXTENSION_ID &&
    surface.extensionSurfaceId === "action-board-detail" &&
    surface.regionClaim === "exclusive",
  );
}

/**
 * Release the legacy exclusive `action-board-detail` companion from the right
 * rail whether it is currently open in `right.tree` or parked in
 * `right.previousTree`, so rail ticket opens never bounce into a floating window.
 */
function releaseActionBoardDetailFromRightRail(
  layout: LayoutPort,
  targetSurfaceId: string | undefined,
): void {
  if (!isSlotStateAllowed("right", true)) return;
  const { regions: { right }, surfaces } = layout.state;
  const openDetails = surfaceIdsInTree(right.tree).filter((id) =>
    isExclusiveActionBoardDetail(surfaces[id]),
  );
  if (openDetails.length > 0) {
    for (const detailId of openDetails) layout.closeSurface(detailId);
    return;
  }
  if (right.mode === "closed") {
    const parkedIds = surfaceIdsInTree(right.previousTree ?? null);
    const parkedDetails = parkedIds.filter((id) =>
      isExclusiveActionBoardDetail(surfaces[id]),
    );
    const targetLivesInParkedRight = Boolean(targetSurfaceId && parkedIds.includes(targetSurfaceId));
    if (
      parkedDetails.length > 0 &&
      (!targetSurfaceId || !surfaces[targetSurfaceId] || targetLivesInParkedRight)
    ) {
      layout.restoreRegion("right");
      for (const detailId of parkedDetails) layout.closeSurface(detailId);
    }
  }
}

function ticketInput(taskRef: string): SurfaceOpenInput | undefined {
  const refs = taskDiscussionRefs({ taskRef });
  return refs
    ? buildExtensionSurfaceOpenInputs({
        extensionId: ACTION_BOARD_EXTENSION_ID,
        surfaceId: ACTION_BOARD_TASK_SURFACE_ID,
        params: refs,
        title: refs.taskRef,
        chatBinding: { resolverId: TASK_DISCUSSION_RESOLVER_ID, target: refs },
      })[0]
    : undefined;
}

/** The same door without a hook (a reference opened from any surface that has the layout). */
export function openTaskTab(layout: LayoutPort, taskRef: string, target?: "rail"): void {
  // Board selections name the rail even before there is a tab to replace.
  // References retain placement and existing tickets still focus in place.
  const input = ticketInput(taskRef);
  if (input && openPhoneTicket(layout, input)) {
    notifyTicketRailOpened();
    return;
  }
  if (input && layout.openTab && !regionHasExclusiveOccupant(layout.state, "main")) {
    if (layout.state.maximized && !(target && docksIntoWholeScreen(layout.state))) layout.restoreMaximizedSurface();
    const id = input.surfaceId;
    if (id && findSurfaceRegion(layout.state, id) === "bottom") {
      layout.moveSurface(id, target ? "right" : "main");
      layout.focusSurface(id);
    } else if (target) {
      releaseActionBoardDetailFromRightRail(layout, input.surfaceId);
      layout.openTab(input, { target });
    } else layout.openTab(input);
    notifyTicketRailOpened();
    return;
  }
  openTaskDiscussionSide(layout, ACTION_BOARD_EXTENSION_ID, ACTION_BOARD_TASK_SURFACE_ID, { taskRef }, { rail: true });
  notifyTicketRailOpened();
}

/**
 * "Open in right rail": the ticket ends in the right rail, also when it is
 * open in the center or in a float. An ordinary open leaves it where it is.
 * `replacing` is swapped only while it stands in the rail itself.
 */
export function openTaskInRail(layout: LayoutPort, taskRef: string, replacing: string | null = null): string | null {
  const input = ticketInput(taskRef);
  const id = input?.surfaceId ?? null;
  if (id && layout.state.surfaces[id] && !isPhoneWorkbench() && findSurfaceRegion(layout.state, id) !== "right") {
    openTaskDiscussionSide(layout, ACTION_BOARD_EXTENSION_ID, ACTION_BOARD_TASK_SURFACE_ID, { taskRef }, { rail: true });
    notifyTicketRailOpened();
    return id;
  }
  if (replacing && layout.state.surfaces[replacing]?.regionAffinity === "right") return openTaskTabReplacing(layout, taskRef, replacing);
  openTaskTab(layout, taskRef, "rail");
  return id;
}

/** Reissue the thread selection to an already mounted tab without remounting its drafts. */
export function requestDiscussionReselection(layout: LayoutPort, surfaceId: string): void {
  layout.updateSurfaceParams(surfaceId, { threadOpenRequest: crypto.randomUUID() });
}

export function openTaskDiscussionSide(
  layout: LayoutPort,
  extensionId: string,
  surfaceId: string,
  params: Readonly<Record<string, unknown>>,
  options: Readonly<{ rail?: boolean }> = {},
) {
  const refs = taskDiscussionRefs(params);
  if (!refs) throw new Error("Invalid task discussion address");
  const [input] = buildExtensionSurfaceOpenInputs({
    extensionId, surfaceId, params: refs, title: refs.taskRef,
    chatBinding: { resolverId: TASK_DISCUSSION_RESOLVER_ID, target: refs },
  });
  if (!input?.surfaceId || input.regionAffinity !== "right" || input.regionClaim !== "shared" || input.companionOf) {
    throw new Error("Task discussions require an independent shared right-panel surface");
  }

  const state = layout.state;
  const id = input.surfaceId;
  const existing = state.surfaces[id];
  if (existing && refs.threadRef) requestDiscussionReselection(layout, id);
  if (openPhoneTicket(layout, input)) return;
  const floating = state.floating.find(overlay => overlay.ref.surfaceId === id);
  if (floating) {
    if (options.rail) {
      if (state.maximized && !docksIntoWholeScreen(state)) layout.restoreMaximizedSurface();
      layout.dockFloatingSurface(floating.id, "right");
    } else layout.focusFloatingSurface(floating.id);
    return;
  }
  // TileFrame focuses the pointer's pane on mouse-down. Native keyboard
  // activation identifies the chip's pane even without a preceding mouse-down.
  const origin = document.activeElement?.closest("[data-surface-id]")?.getAttribute("data-surface-id") ??
    state.activeSurfaceId;
  const originSurface = state.surfaces[origin];
  const originRegion = originSurface?.chatBinding?.resolverId !== TASK_DISCUSSION_RESOLVER_ID
    ? findSurfaceRegion(state, origin) : null;
  // Keep the originating rail chat mounted. Move an old drawer tab before
  // restoring any region so the drawer never opens during the transfer.
  const region = existing && state.regions[existing.regionAffinity];
  if (!options.rail && originRegion === "right" && state.maximized?.surfaceId !== origin &&
      layout.openTab && !regionHasExclusiveOccupant(state, "main")) {
    if (existing) {
      if (region?.id !== "main") layout.moveSurface(id, "main");
      layout.focusSurface(id);
    } else {
      layout.openTab(input, { target: "main" });
    }
    return;
  }
  if (region?.id === "bottom") {
    layout.moveSurface(id, "right");
    layout.focusSurface(id);
    return;
  }
  if (region && region.mode !== "open" && region.id !== "main" && region.id !== "left") {
    layout.restoreRegion(region.id);
  }
  // Keep the canonical id independent of the tab's placement. A maximized
  // chat covers all tiled regions, so reveal the task in the floating layer.
  if (!existing) layout.openSurface({ ...input, regionAffinity: "right" });
  if (options.rail) {
    if (state.maximized && !docksIntoWholeScreen(state)) layout.restoreMaximizedSurface();
  } else if (state.maximized?.surfaceId === origin) {
    layout.floatSurface(id);
    return;
  }
  if (region && options.rail && docksIntoWholeScreen(state)) {
    layout.snapSurface(id, "right");
  } else if (region) {
    const originLeaf = originRegion === region.id ? findLeaf(region.tree, origin) : null;
    if (options.rail) {
      // Already somewhere else (the main region, below the rail): back to the rail.
      if (region.id !== "right") layout.moveSurface(id, "right");
    } else if (region.id === "main" || (originLeaf && originLeaf === findLeaf(region.tree, id))) {
      // Only one tab in a leaf stays mounted. Rehome the existing task so
      // refocusing it can keep the initiating side chat and its draft alive.
      layout.moveSurface(id, "right");
      if (originLeaf) layout.focusSurface(origin);
    }
    layout.focusSurface(id);
  }
}

/**
 * Open a task in the right panel IN PLACE OF `replacing` (a task tab this
 * caller opened before): the same tab position becomes the new task, so
 * clicking ticket after ticket swaps one tab instead of piling up tabs.
 * When `replacing` is gone, floating, not a task tab, or already this task,
 * request the rail through `openTaskTab`. Returns the task tab's surface id.
 */
export function openTaskTabReplacing(layout: LayoutPort, taskRef: string, replacing: string | null): string | null {
  const refs = taskDiscussionRefs({ taskRef });
  if (!refs) throw new Error("Invalid task discussion address");
  const [input] = buildExtensionSurfaceOpenInputs({
    extensionId: ACTION_BOARD_EXTENSION_ID, surfaceId: ACTION_BOARD_TASK_SURFACE_ID, params: refs, title: refs.taskRef,
    chatBinding: { resolverId: TASK_DISCUSSION_RESOLVER_ID, target: refs },
  });
  if (!input?.surfaceId) return null;
  if (openPhoneTicket(layout, input)) {
    notifyTicketRailOpened();
    return input.surfaceId;
  }
  const state = layout.state;
  const old = replacing && replacing !== input.surfaceId ? state.surfaces[replacing] : undefined;
  const floating = old ? state.floating.some((overlay) => overlay.ref.surfaceId === old.id) : false;
  const region = old ? state.regions[old.regionAffinity] : undefined;
  if (!old || floating || old.chatBinding?.resolverId !== TASK_DISCUSSION_RESOLVER_ID || !region ||
      (region.id !== "right" && region.id !== "main") || (state.maximized && !isBesideWholeScreen(state, old.id)) || state.surfaces[input.surfaceId]) {
    openTaskTab(layout, refs.taskRef, "rail");
    return input.surfaceId;
  }
  if (region.id !== "main" && region.mode !== "open") layout.restoreRegion(region.id);
  const id = layout.convertSurface(old.id, { ...input, regionAffinity: old.regionAffinity });
  layout.focusSurface(id);
  notifyTicketRailOpened();
  return id;
}

/** `openTaskTabReplacing` for a surface that may have no layout (null there). */
export function useOpenTaskTabReplacing(): ((taskRef: string, replacing: string | null, threadId?: string, inRail?: boolean) => string | null) | null {
  const layout = useLayoutPortOptional();
  const open = useCallback((taskRef: string, replacing: string | null, threadId?: string, inRail?: boolean) => {
    if (!layout) return null;
    const id = (inRail ? openTaskInRail : openTaskTabReplacing)(layout, taskRef, replacing);
    if (id && (threadId || layout.state.surfaces[id]?.params?.openThreadId)) {
      layout.updateSurfaceParams(id, { openThreadId: threadId ?? null });
    }
    return id;
  }, [layout]);
  return layout ? open : null;
}
