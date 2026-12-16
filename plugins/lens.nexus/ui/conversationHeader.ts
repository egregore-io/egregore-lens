// C36 first consumer: the header descriptor of the `nexus-conversation`
// surface (docs/contracts/surface-header-descriptor.md).
//
// Session panes resolve identity ONLY from the captured
// {gatewayUrl, agentId, sessionId} params, with the same helpers the pane
// itself uses (`laneSourceCurrent`, `memberForAgent` with exact authority),
// and ONLY from a roster that provably belongs to that source (see
// `rosterFromCapturedSource`). Connected elsewhere, disconnected, no captured
// source, a roster that was not read from the captured source, unknown or
// ambiguous: no descriptor, so the host keeps the pane's existing title and
// logo; never a successor's, a same-named agent's or another Gateway's
// identity. Presence is offline only on explicit offline evidence. Threads
// and DMs carry a title only. Updates ride the existing store subscription.
import { resolveAgentActivity } from "./agentActivity";
import { harnessKind, isLivePresence, type NexusMember } from "./model";
import type {
  PresentationMark,
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
  SurfaceHeaderInstance,
} from "./plugin-api";
import { conversationTitle, type NexusUi } from "./runtime";
import { avatarForMember, type NexusSnapshot } from "./store";

/**
 * Roster provenance. `NexusStore.refreshOnce` commits a connected `status`
 * together with the `members` read by that same refresh, and records a failed
 * members read as `errors.members` while it RETAINS the previous roster (which
 * may belong to another Gateway or an older read). No other path commits a
 * connected status. So the roster belongs to the connected status's Gateway
 * exactly when the latest commit carries no members error; anything else is
 * cached truth and must not be shown as this source's identity.
 */
export function rosterFromCapturedSource(snapshot: NexusSnapshot, gatewayUrl: string): boolean {
  const status = snapshot.status;
  return (
    status?.connected === true &&
    status.gatewayUrl === gatewayUrl &&
    snapshot.errors.members === undefined
  );
}

/** Only explicit evidence: live (online/busy) or the literal "offline". */
function presenceStatus(presence: string | null | undefined): SurfaceHeaderDescriptor["status"] {
  if (isLivePresence(presence)) return { tone: "positive", label: "online" };
  if (presence === "offline") return { tone: "neutral", label: "offline" };
  return { tone: "neutral", label: "unknown" };
}

// Amendment 1: the ONLY harness → host mark mapping. Anything else (hermes,
// pi, egregore, human, other) has no mark and keeps its plain text.
const HARNESS_MARKS: Readonly<Partial<Record<string, { id: string; name: string }>>> = {
  claude: { id: "claude-code", name: "Claude" },
  codex: { id: "codex", name: "Codex" },
  opencode: { id: "opencode", name: "OpenCode" },
};

/**
 * The provider mark of an EXACT, provenance-checked member: harness + state in
 * the accessible label, the state alone as the tooltip, emphasis from the same
 * presence evidence (all three from one read, never mixed). Online or busy is
 * normal "Online"; explicit "offline" is muted "Offline"; anything else is
 * muted "Status unknown", never offline. `null` for an unmapped harness.
 */
export function memberPresenceMark(member: NexusMember): PresentationMark | null {
  const harness = member.agent?.trim() ? harnessKind(member.agent) : null;
  const mapped = harness ? HARNESS_MARKS[harness] : undefined;
  if (!mapped) return null;
  if (isLivePresence(member.presence)) {
    return { id: mapped.id, label: `${mapped.name}, online`, tooltip: "Online", emphasis: "normal" };
  }
  if (member.presence === "offline") {
    return { id: mapped.id, label: `${mapped.name}, offline`, tooltip: "Offline", emphasis: "muted" };
  }
  return {
    id: mapped.id,
    label: `${mapped.name}, status unknown`,
    tooltip: "Status unknown",
    emphasis: "muted",
  };
}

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
  const node = params.node?.trim() ? params.node.trim().toLowerCase() : undefined;
  const authority = { agentId, sessionId, gatewayUrl, ...(node ? { node } : {}) };
  if (!ui.laneSourceCurrent(authority)) return null;
  if (!rosterFromCapturedSource(ui.store.getSnapshot(), gatewayUrl)) return null;
  const member = ui.memberForAgent(target, authority);
  if (!member) return null;
  // Worded like the members-list chip (and the Fleet detail); none when the
  // member reports no harness.
  const harness = member.agent?.trim() ? harnessKind(member.agent) : null;
  const mark = memberPresenceMark(member);
  const activity = resolveAgentActivity({
    member,
    gatewayOffline: Boolean(ui.store.getSnapshot().gatewayOffline),
  });
  return {
    title: conversationTitle("session", member.name),
    leading: { kind: "avatar", seed: avatarForMember(member, ui.store.getSnapshot().avatars).seed },
    ...(harness ? { subtitle: harness } : {}),
    // The mark carries presence (label, tooltip, emphasis), so the separate
    // status word is omitted; without a mark the status stays.
    ...(mark ? { subtitleMark: mark } : { status: presenceStatus(member.presence) }),
    // T-1545: live tab-strip activity indicator shared with rail & lane header,
    // driven directly from Nexus presence even when this tab is inactive/unmounted.
    tabStatus: {
      tone: activity.laneState.tone,
      label: activity.laneState.label,
    },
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
