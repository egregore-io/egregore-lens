// C36 first consumer: the header descriptor of the `nexus-conversation`
// surface (docs/contracts/surface-header-descriptor.md).
//
// Session panes resolve identity ONLY from the captured
// {gatewayUrl, agentId, sessionId} params, with the same helpers the pane
// itself uses (`laneSourceCurrent`, `memberForAgent` with exact authority).
// Connected elsewhere, disconnected, no captured source, unknown or ambiguous:
// no descriptor, so the host keeps the pane's existing title and logo; never
// a successor's or a same-named agent's identity. Threads and DMs carry a
// title only. Updates ride the plugin's existing store subscription.
import { harnessKind, isLivePresence } from "./model";
import type {
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
  SurfaceHeaderInstance,
} from "./plugin-api";
import { conversationTitle, type NexusUi } from "./runtime";
import { avatarForMember, type NexusSnapshot } from "./store";

function conversationHeaderDescriptor(
  ui: NexusUi,
  params: SurfaceHeaderInstance["params"],
): SurfaceHeaderDescriptor | null {
  // Same mode rule as the conversation surface.
  const mode = params.mode === "session" ? "session" : params.mode === "dm" ? "dm" : "thread";
  const target = params.target ?? "";
  if (!target) return null;
  if (mode !== "session") return { title: conversationTitle(mode, target) };
  const agentId = params.agentId?.trim() ?? "";
  const sessionId = params.sessionId?.trim() ?? "";
  const gatewayUrl = params.gatewayUrl?.trim() ? params.gatewayUrl : "";
  if (!agentId || !sessionId || !gatewayUrl) return null;
  const authority = { agentId, sessionId, gatewayUrl };
  if (!ui.laneSourceCurrent(authority)) return null;
  const member = ui.memberForAgent(target, authority);
  if (!member) return null;
  // Worded like the members-list chip (and the Fleet detail); none when the
  // member reports no harness.
  const harness = member.agent?.trim() ? harnessKind(member.agent) : null;
  return {
    title: conversationTitle("session", member.name),
    leading: { kind: "avatar", seed: avatarForMember(member, ui.store.getSnapshot().avatars).seed },
    ...(harness ? { subtitle: harness } : {}),
    status: isLivePresence(member.presence)
      ? { tone: "positive", label: "online" }
      : { tone: "neutral", label: "offline" },
  };
}

function sameDescriptor(a: SurfaceHeaderDescriptor | null, b: SurfaceHeaderDescriptor | null): boolean {
  return a === b || (a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));
}

export function makeConversationHeader(ui: NexusUi): SurfaceHeaderFactory {
  return (instance) => {
    let readAt: NexusSnapshot | null = null;
    let current: SurfaceHeaderDescriptor | null = null;
    return {
      // Recomputed only when the store snapshot changes; the reference stays
      // stable while the content is unchanged.
      getSnapshot() {
        const snapshot = ui.store.getSnapshot();
        if (snapshot === readAt) return current;
        readAt = snapshot;
        const next = conversationHeaderDescriptor(ui, instance.params);
        if (!sameDescriptor(current, next)) current = next;
        return current;
      },
      subscribe: (listener) => ui.store.subscribe(listener),
    };
  };
}
