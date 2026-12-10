import type { ChatPlaneContract } from "./plugin-api";

type ProjectScope = NonNullable<
  Parameters<ChatPlaneContract["buildConversation"]>[0]["composer"]["projectScope"]
>;

/**
 * T-969: a pane owns its session's project, so the choice must bind to the
 * exact Gateway, session id and a stable Lens project id. Nexus has no safe
 * place for that yet:
 * - agent metadata (`metadata.lens.project`) is shared by every session of
 *   the agent, so a retained pane would change the current session too;
 * - `PATCH /sessions/:id/metadata` (installed b62ceeec) REPLACES the whole
 *   session bag with no revision fence and lets any signed-in caller write
 *   any session, so one key cannot be set without risking other writers.
 * Until Nexus offers a session-scoped field, the picker is shown unavailable
 * with this reason and never writes. The agent's launch project, if any, is
 * shown for context only.
 */
export const NEXUS_SESSION_PROJECT_UNAVAILABLE =
  "Nexus cannot save a project for one session yet; shown is the agent's launch project";

export const NEXUS_PEER_PROJECT_UNAVAILABLE = "A peer lane's project is set on its own machine";

export function nexusSessionProjectScope(input: {
  remote: boolean;
  agentLaunchProject: string | null;
}): ProjectScope {
  const disabledReason = input.remote
    ? NEXUS_PEER_PROJECT_UNAVAILABLE
    : NEXUS_SESSION_PROJECT_UNAVAILABLE;
  return {
    current: input.agentLaunchProject ? { id: null, name: input.agentLaunchProject } : null,
    disabledReason,
    select: () => {
      throw new Error(disabledReason);
    },
  };
}
