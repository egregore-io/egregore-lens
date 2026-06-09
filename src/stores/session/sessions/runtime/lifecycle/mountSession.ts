import type { ActiveProfileResult } from "@/runtime/types/profiles";
import type { InitResult } from "@/runtime/types/sessions";

export type LoadMountedSession = (
  sessionId: string,
  epoch?: number,
) => Promise<InitResult>;

export type InitAgentForSession = (
  provider: string,
  scaffolds: string[],
  sessionId: string | null,
  epoch: number,
  navigationClientId: string,
) => Promise<InitResult>;

export async function loadOrInitSessionForTurn({
  targetSessionId,
  dispatchProfile,
  epoch,
  navigationClientId,
  loadMountedSession,
  initAgent,
}: {
  targetSessionId: string;
  dispatchProfile: ActiveProfileResult | null;
  epoch: number;
  navigationClientId: string;
  loadMountedSession: LoadMountedSession;
  initAgent: InitAgentForSession;
}) {
  let init = await loadMountedSession(targetSessionId, epoch);
  if (
    init.agent_id === "" &&
    (init.snapshot.messages?.length ?? 0) === 0 &&
    dispatchProfile?.bundle.provider
  ) {
    init = await initAgent(
      dispatchProfile.bundle.provider,
      dispatchProfile.bundle.scaffolds,
      targetSessionId,
      epoch,
      navigationClientId,
    );
  }
  return init;
}
