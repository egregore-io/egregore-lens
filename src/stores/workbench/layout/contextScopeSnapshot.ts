import { useMemo } from "react";
import type {
  ContextRef,
  ContextScopeSnapshot,
} from "@/ui/workbench/protocol/contextScopeBinding";
import type {
  SurfaceInstance,
  WorkbenchLayoutState,
} from "@/ui/workbench/protocol/tiling";
import { useLayoutPort } from "@/stores/workbench/layout/layoutStore";

export function contextScopeSnapshotFromLayoutState(
  state: WorkbenchLayoutState,
): ContextScopeSnapshot {
  const mainSurfaceId = state.regions.main.activeSurfaceId;
  const mainSurface = mainSurfaceId ? state.surfaces[mainSurfaceId] : undefined;
  if (!mainSurface?.contextScopeBinding) return {};
  const sessionRef = sessionRefForSurface(mainSurface);
  return {
    activeMainSurface: {
      surfaceId: mainSurface.id,
      contextScopeBinding: mainSurface.contextScopeBinding,
      ...(sessionRef ? { sessionRef } : {}),
    },
  };
}

export function useContextScopeSnapshot(): ContextScopeSnapshot {
  const layout = useLayoutPort();
  return useMemo(
    () => contextScopeSnapshotFromLayoutState(layout.state),
    [layout.state],
  );
}

function sessionRefForSurface(surface: SurfaceInstance): ContextRef | null {
  if (surface.sessionId) {
    return { kind: "egregore.session", id: surface.sessionId };
  }
  const subject = surface.chatBinding?.bindingRef?.subject;
  if (subject?.kind === "egregore.session" && subject.id) {
    return { kind: "egregore.session", id: subject.id, label: subject.label };
  }
  return null;
}
