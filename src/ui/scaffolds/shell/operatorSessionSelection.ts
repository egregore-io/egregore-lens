import { useLayoutEffect, useMemo } from "react";
import type { LayoutPort } from "@/ports";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { toast } from "@/stores/toasts";
import type { OperatorSessionIdentity } from "@/ui/workbench/contracts/types";
import { useSurfaceFrameKey } from "@/ui/workbench/frame/surfaceHeader";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";
import { isShellTabOpen, sessionShellKeyOfTab } from "@/ui/terminal/shellTabs";
import { localShellsAvailable } from "@/ui/terminal/localShell";

export function operatorSessionShellKey(identity: OperatorSessionIdentity | undefined): string | null {
  if (!identity?.sessionId.trim()) return null;
  if (identity.kind === "linked" && (!identity.gatewayUrl.trim() || !identity.agentId.trim())) return null;
  return encodeURIComponent(JSON.stringify(identity.kind === "native"
    ? ["native", identity.sessionId]
    : ["linked", identity.gatewayUrl, identity.node ?? "", identity.agentId, identity.sessionId]));
}

type Selection = Readonly<{ frame: string; sessionKey: string | null }>;
const selected = new WeakMap<NonNullable<LayoutPort["getState"]>, Selection>();
type ShellOpener = { sessionKey: string; open(): Promise<void> };
const shellOpeners = new WeakMap<NonNullable<LayoutPort["getState"]>, Map<string, ShellOpener>>();

/** Opening a main agent lane also focuses its paired right-hand inspector.
 * That exact inspector still represents the main chat, not a second session. */
function isPairedInspector(state: WorkbenchLayoutState, frame: string, sessionKey: string | null) {
  if (!sessionKey || state.activeRegionId !== "right" || state.regions.main.activeSurfaceId !== frame) return false;
  const inspector = state.activeSurfaceId ? state.surfaces[state.activeSurfaceId] : undefined;
  const source = state.surfaces[frame];
  const params = inspector?.params;
  if (inspector?.presentation !== "inspector" || !source?.extensionId || source.extensionId !== inspector.extensionId ||
      typeof params?.gatewayUrl !== "string" || typeof params.agentId !== "string" ||
      typeof params.sessionId !== "string") return false;
  return operatorSessionShellKey({
    kind: "linked", gatewayUrl: params.gatewayUrl, agentId: params.agentId, sessionId: params.sessionId,
    ...(typeof params.node === "string" ? { node: params.node } : {}),
  }) === sessionKey;
}

/** Header slots use the same exact chat contract and folder proof as Run. */
export function useOperatorShellOpener(frame: string | null | undefined, opener: ShellOpener | null) {
  const read = useLayoutPortOptional()?.getState;
  useLayoutEffect(() => {
    if (!read || !frame || !opener) return;
    let registry = shellOpeners.get(read);
    if (!registry) shellOpeners.set(read, registry = new Map());
    registry.set(frame, opener);
    return () => { if (registry.get(frame) === opener) registry.delete(frame); };
  }, [frame, opener, read]);
}

export function openChatOperatorShell(layout: LayoutPort, frame: string, sessionKey: string) {
  const opener = layout.getState && shellOpeners.get(layout.getState)?.get(frame);
  if (opener?.sessionKey === sessionKey) void opener.open();
  else toast({ kind: "error", message: "This session’s Shell is not ready yet." });
}

/** While its own Shell tab is in use, the chat that owns that Shell keeps the selection
 * (story 3: the session's Shell is a tab, not a drawer following the selection). */
function isOwnShellTab(state: WorkbenchLayoutState, selection: Selection): boolean {
  return selection.sessionKey !== null &&
    sessionShellKeyOfTab(state, state.activeSurfaceId) === selection.sessionKey;
}

export function selectedOperatorShellSession(layout: LayoutPort): Selection | undefined {
  if (!layout.getState) return undefined;
  const selection = selected.get(layout.getState);
  const state = layout.getState();
  return selection && state.surfaces[selection.frame] &&
    (state.activeSurfaceId === selection.frame || isOwnShellTab(state, selection) ||
      isPairedInspector(state, selection.frame, selection.sessionKey))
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
}

/** Only the selected workbench frame is the Shell selection. While using its
 * own Shell tab, the originating frame still owns the selection. A background
 * chat mounting or updating never changes it, and no Shell tab follows it. */
export function useOperatorShellSelection(sessionKey: string | null) {
  const layout = useLayoutPortOptional();
  const frame = useSurfaceFrameKey();
  useLayoutEffect(() => {
    const state = layout?.getState?.();
    if (!layout || !frame || !state?.surfaces[frame]) return;
    if (state.activeSurfaceId === frame ||
        isPairedInspector(state, frame, sessionKey) ||
        (selectedOperatorShellSession(layout)?.frame === frame &&
          sessionShellKeyOfTab(state, state.activeSurfaceId) === sessionKey)) {
      selectOperatorShellSession(layout, frame, sessionKey);
    }
  }, [frame, layout, sessionKey]);
  return frame;
}

/** Read-only shell availability & open state for an operator session, keeping
 * workbench layout store access inside the host shell layer. */
export function useChatOperatorShellState(
  identity: OperatorSessionIdentity | undefined,
  frameKey?: string | null,
): Readonly<{ offered: boolean; open: boolean; waiting: boolean }> {
  const layout = useLayoutPortOptional();
  const contextFrame = useSurfaceFrameKey();
  const resolvedFrame = frameKey ?? contextFrame;
  const offered = localShellsAvailable();
  const sessionKey = operatorSessionShellKey(identity);
  const open = Boolean(layout && sessionKey && isShellTabOpen(layout, { sessionKey }));
  const waiting = offered && (!layout || !sessionKey || !resolvedFrame);
  return useMemo(() => ({ offered, open, waiting }), [offered, open, waiting]);
}
