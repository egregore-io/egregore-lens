import { useLayoutEffect } from "react";
import type { LayoutPort } from "@/ports";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import type { OperatorSessionIdentity } from "@/ui/workbench/contracts/types";
import { useSurfaceFrameKey } from "@/ui/workbench/frame/surfaceHeader";
import { syncOperatorShellDrawer } from "./openFloatingShell";

export function operatorSessionShellKey(identity: OperatorSessionIdentity | undefined): string | null {
  if (!identity?.sessionId.trim()) return null;
  if (identity.kind === "linked" && (!identity.gatewayUrl.trim() || !identity.agentId.trim())) return null;
  return encodeURIComponent(JSON.stringify(identity.kind === "native"
    ? ["native", identity.sessionId]
    : ["linked", identity.gatewayUrl, identity.node ?? "", identity.agentId, identity.sessionId]));
}

type Selection = Readonly<{ frame: string; sessionKey: string | null }>;
const selected = new WeakMap<NonNullable<LayoutPort["getState"]>, Selection>();

export function selectedOperatorShellSession(layout: LayoutPort): Selection | undefined {
  if (!layout.getState) return undefined;
  const selection = selected.get(layout.getState);
  const state = layout.getState();
  return selection && state.surfaces[selection.frame] &&
    (state.activeSurfaceId === selection.frame || state.activeRegionId === "bottom")
    ? selection
    : undefined;
}

export function selectOperatorShellSession(layout: LayoutPort, frame: string, sessionKey: string | null) {
  const read = layout.getState;
  if (!read || !read().surfaces[frame]) return;
  const previous = selected.get(read);
  if (previous?.frame !== frame || previous.sessionKey !== sessionKey) {
    selected.set(read, { frame, sessionKey });
  }
  syncOperatorShellDrawer(layout, sessionKey ? { sessionKey } : {});
}

/** Only the selected workbench frame drives the drawer. While using the
 * drawer, its originating frame still owns the selection. A background chat
 * mounting or updating must never change either shell. */
export function useOperatorShellSelection(sessionKey: string | null) {
  const layout = useLayoutPortOptional();
  const frame = useSurfaceFrameKey();
  useLayoutEffect(() => {
    const state = layout?.getState?.();
    if (!layout || !frame || !state?.surfaces[frame]) return;
    if (state.activeSurfaceId === frame ||
        (state.activeRegionId === "bottom" && selectedOperatorShellSession(layout)?.frame === frame)) {
      selectOperatorShellSession(layout, frame, sessionKey);
    }
  }, [frame, layout, sessionKey]);
  return frame;
}
