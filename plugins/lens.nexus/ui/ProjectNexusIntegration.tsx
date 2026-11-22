import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { Link2, Plus, Users, X } from "lucide-react";
import type {
  ProjectAgentWorkdir,
  ProjectCommentDeliveryInput,
  ProjectCommentDeliveryResult,
  ProjectFleetLinkRow,
  ProjectIntegrationBinding,
  ProjectIntegrationOpenInput,
  ProjectIntegrationOpenTarget,
  ProjectIntegrationRenderProps,
  ProjectIntegrationRuntimeLink,
  ProjectRuntimeLinkActions,
  RuntimeLinkResult,
} from "./plugin-api";
import {
  harnessKind,
  isLivePresence,
  visibleMembers,
  type NexusMember,
  type NexusThread,
  type NexusRuntime,
} from "./model";
import type { NexusSnapshot } from "./store";
import { memberPresenceMark, rosterFromCapturedSource } from "./conversationHeader";
import { exactAgentSideChatTarget, exactThreadSideChatTarget } from "./exactAgentSideChat";
import { Identicon } from "./identicon";

// Project runtime links (contract C35, docs/contracts/project-runtime-link-port.md).
//
// A link is (project, kind, source, target). For Nexus, `source` is the
// connected `status.gatewayUrl` exactly as the store reports it, and:
// - `nexus-agent`: target = the agent's durable Gateway identity (`agentId`).
//   The saved link is agent-level. Open resolves that exact agentId in the
//   CURRENT roster of the SAME source and captures its then-current session.
//   Names are labels only and never used for matching.
// - `nexus-thread`: target = the thread's exact NAME, the only identifier the
//   Gateway exposes for a thread (its internal id is not on the wire). A link
//   resolves only on the SAME source, to the one thread of that exact name
//   in the current list; it is never matched by a near name. Open returns the
//   thread as its own right-panel tab bound to {Gateway, name}; the side
//   conversation reads, posts and subscribes through the backend's source-
//   fenced thread routes (expectedGatewayUrl). A renamed thread no longer
//   resolves (relink it); a thread deleted and re-created under the same name
//   on the same Gateway is not told apart.
// A null source (legacy row) is "unresolved": shown, never matched by name,
// never opened, never removed from here.

export const NEXUS_AGENT_LINK_KIND = "nexus-agent";
export const NEXUS_THREAD_LINK_KIND = "nexus-thread";
const NEXUS_PLUGIN_ID = "lens.nexus";
const NEXUS_INTEGRATION_ID = "nexus";
const SOURCE_MAX = 512;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
// Unicode category Cc: U+0000-U+001F and U+007F-U+009F.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export type ProjectThreadMessage = {
  key: string;
  author: string;
  body: string;
  when: number;
};

export type ProjectNexusUi = {
  store: {
    getSnapshot(): NexusSnapshot;
    subscribe(listener: () => void): () => void;
    refresh(): Promise<void>;
  };
  conversationRows(
    mode: "thread",
    target: string,
  ): Promise<readonly ProjectThreadMessage[]>;
  /** The plugin's backend door; working-directory reads use `agent_runtimes` (C35). */
  ctx?: { backend: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> } };
  /**
   * The operator's DM to one agent by its stable id, with the Gateway's
   * receipt (`nexus.dm_agent`). Absent on a UI that cannot send comments.
   */
  sendAgentDm?(input: {
    agentId: string;
    name: string;
    message: string;
    idempotencyKey: string;
    gatewayUrl: string;
  }): Promise<unknown>;
};

export type NexusLinkResolution =
  | { state: "resolved"; kind: "nexus-agent"; member: NexusMember; gatewayUrl: string }
  | { state: "resolved"; kind: "nexus-thread"; thread: NexusThread; gatewayUrl: string }
  | { state: "unavailable"; reason: string }
  | { state: "unresolved" };

export type ProjectNexusLinkEntry = {
  link: ProjectIntegrationRuntimeLink;
  resolution: NexusLinkResolution;
};

const UNRESOLVED_COPY = "Unresolved source — relink required";

/**
 * Checks a Gateway URL as a NEW link source, on the raw string, without
 * parsing it into another string (C35 Amendments 2 and 7.6). Returns the
 * problem, or null when the exact string may be stored.
 */
export function gatewaySourceProblem(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return "the address is empty";
  // Storage counts Unicode code points, not UTF-16 units.
  if (Array.from(raw).length > SOURCE_MAX) return `the address is longer than ${SOURCE_MAX} characters`;
  if (CONTROL.test(raw)) return "the address contains control characters";
  if (/\s/.test(raw)) return "the address contains whitespace";
  if (raw.includes("?")) return "the address carries a query";
  if (raw.includes("#")) return "the address carries a fragment";
  const scheme = /^(https?):\/\//i.exec(raw);
  if (!scheme) return "the address is not an http(s) URL";
  const rest = raw.slice(scheme[0].length);
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  if (authority.includes("@")) return "the address carries user credentials";
  const hostPort = /^(\[[^\]]+\]|[^:]+)(:\d{1,5})?$/.exec(authority);
  if (!hostPort) return "the address has no host";
  if (!LOOPBACK_HOSTS.has(hostPort[1]!.toLowerCase())) return "the address is not a local Gateway";
  return null;
}

function isNexusLinkKind(kind: string): boolean {
  return kind === NEXUS_AGENT_LINK_KIND || kind === NEXUS_THREAD_LINK_KIND;
}

/** Resolves one link against the store's CURRENT connected Gateway. */
export function resolveNexusLink(
  link: ProjectIntegrationRuntimeLink,
  snapshot: NexusSnapshot,
): NexusLinkResolution {
  // `undefined` covers a host older than C35 that sends no source at all.
  if (link.source === null || link.source === undefined) return { state: "unresolved" };
  const status = snapshot.status;
  const gatewayUrl = status?.connected ? status.gatewayUrl : null;
  if (typeof gatewayUrl !== "string" || gatewayUrl.length === 0) {
    return { state: "unavailable", reason: "Nexus is not connected" };
  }
  if (link.source !== gatewayUrl) {
    return { state: "unavailable", reason: "Linked on another Gateway" };
  }
  if (link.kind === NEXUS_AGENT_LINK_KIND) {
    const matches = visibleMembers(snapshot.members).filter(
      (member) => member.agentId === link.target_id,
    );
    if (matches.length === 0) return { state: "unavailable", reason: "Not on this Gateway" };
    if (matches.length > 1) {
      return { state: "unavailable", reason: "More than one session; open it from Nexus" };
    }
    const member = matches[0]!;
    if (!member.sessionId?.trim() || !member.name.trim()) {
      return { state: "unavailable", reason: "No current session" };
    }
    return { state: "resolved", kind: NEXUS_AGENT_LINK_KIND, member, gatewayUrl };
  }
  if (link.kind === NEXUS_THREAD_LINK_KIND) {
    const matches = snapshot.threads.filter((thread) => thread.name === link.target_id);
    if (matches.length === 0) return { state: "unavailable", reason: "Not on this Gateway" };
    if (matches.length > 1) return { state: "unavailable", reason: "More than one thread of this name" };
    return { state: "resolved", kind: NEXUS_THREAD_LINK_KIND, thread: matches[0]!, gatewayUrl };
  }
  return { state: "unavailable", reason: "Not a Nexus link" };
}

/** This project's Nexus links, resolved, in stored order. */
export function projectNexusLinks(
  runtimeLinks: readonly ProjectIntegrationRuntimeLink[],
  snapshot: NexusSnapshot,
  projectId: string,
): { agents: ProjectNexusLinkEntry[]; threads: ProjectNexusLinkEntry[] } {
  const entries = runtimeLinks
    .filter((link) => link.project_id === projectId && isNexusLinkKind(link.kind))
    .map((link) => ({ link, resolution: resolveNexusLink(link, snapshot) }));
  return {
    agents: entries.filter((entry) => entry.link.kind === NEXUS_AGENT_LINK_KIND),
    threads: entries.filter((entry) => entry.link.kind === NEXUS_THREAD_LINK_KIND),
  };
}

export function dedupeProjectThreadMessages<T extends { key: string }>(
  rows: readonly T[],
): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.key)) return false;
    seen.add(row.key);
    return true;
  });
}

/**
 * `selectedId` is a LINK id. The link is read from the host's current
 * `runtimeLinks` for this open, never from a render cache. Anything that
 * cannot be established exactly opens the provider's own home with no target:
 * never a substitute conversation, and never a launch, revive, terminal
 * attach or send.
 */
export function openProjectNexusLink(
  snapshot: NexusSnapshot,
  input: ProjectIntegrationOpenInput,
): ProjectIntegrationOpenTarget {
  const home: ProjectIntegrationOpenTarget = {
    extensionId: NEXUS_PLUGIN_ID,
    surfaceId: "nexus",
    params: { projectId: input.projectId },
  };
  if (!input.selectedId) return home;
  const link = (input.runtimeLinks ?? []).find((candidate) => candidate.id === input.selectedId);
  if (!link || link.project_id !== input.projectId || !isNexusLinkKind(link.kind)) return home;
  const resolution = resolveNexusLink(link, snapshot);
  // Only an exactly resolved link opens.
  if (resolution.state !== "resolved") return home;
  // A thread opens as its own RIGHT-panel tab, one per exact Gateway + name;
  // the dashboard stays in the centre.
  if (resolution.kind === NEXUS_THREAD_LINK_KIND) {
    return exactThreadSideChatTarget(
      { gatewayUrl: resolution.gatewayUrl, thread: resolution.thread.name },
      input.projectId,
    );
  }
  // The agent's chat opens as its own RIGHT-panel tab, one per exact
  // Gateway + agent + session; the dashboard stays in the centre.
  const { member, gatewayUrl } = resolution;
  return exactAgentSideChatTarget(
    { gatewayUrl, agentId: member.agentId!, sessionId: member.sessionId },
    member.name,
    input.projectId,
  );
}

/**
 * Fleet rows for the `nexus-agent` links the host passes in, resolved by the
 * same rules as the panel. `online` = live presence (online or busy), never
 * "working"; `offline` only when the roster positively reports it; anything
 * that cannot be established is `unavailable`. Thread links are ignored.
 */
export function projectNexusFleetRows(
  links: readonly ProjectIntegrationRuntimeLink[],
  snapshot: NexusSnapshot,
): ProjectFleetLinkRow[] {
  return links
    .filter((link) => link.kind === NEXUS_AGENT_LINK_KIND)
    .map((link): ProjectFleetLinkRow => {
      const resolution = resolveNexusLink(link, snapshot);
      if (resolution.state === "unresolved") {
        return { linkId: link.id, label: storedLabel(link), state: "unresolved" };
      }
      if (resolution.state === "unavailable") {
        return { linkId: link.id, label: storedLabel(link), state: "unavailable" };
      }
      if (resolution.kind !== NEXUS_AGENT_LINK_KIND) {
        return { linkId: link.id, label: storedLabel(link), state: "unavailable" };
      }
      const { member } = resolution;
      // Detail = the harness of the EXACT resolved member, worded like the
      // members list chip; none when the member reports no harness.
      const harness = member.agent?.trim() ? harnessKind(member.agent) : null;
      // Amendment 1: the provider mark replaces that text, only for a mapped
      // harness and only from a roster read from the link's own source (the
      // header's provenance rule); the detail stays its fallback text.
      const mark = harness && rosterFromCapturedSource(snapshot, resolution.gatewayUrl)
        ? memberPresenceMark(member)
        : null;
      const detail = harness ? { detail: harness, ...(mark ? { detailMark: mark } : {}) } : {};
      if (isLivePresence(member.presence)) {
        return { linkId: link.id, label: member.name, state: "online", ...detail };
      }
      if (member.presence === "offline") {
        return { linkId: link.id, label: member.name, state: "offline", ...detail };
      }
      return { linkId: link.id, label: member.name, state: "unavailable", ...detail };
    });
}

/** At most this many linked agents are read per working-directory request. */
export const WORKDIR_LINK_LIMIT = 32;

/**
 * Working directories of the `nexus-agent` links the host passes (C35
 * "Agent working directories"). Each link must resolve EXACTLY (same
 * Gateway, one member with that agentId and a session); its runtime rows are
 * read through the existing `agent_runtimes` command (Gateway runtime rows,
 * `cwd`) and the member's current session row is used, else the Gateway's
 * active row. Only an absolute `cwd` is reported. Rows read after the store
 * moved to another Gateway are dropped. Nothing is cached or polled.
 */
export async function projectNexusAgentWorkdirs(
  links: readonly ProjectIntegrationRuntimeLink[],
  snapshot: () => NexusSnapshot,
  readRuntimes: (agentId: string) => Promise<readonly NexusRuntime[]>,
): Promise<ProjectAgentWorkdir[]> {
  const start = snapshot();
  const wanted = links
    .filter((link) => link.kind === NEXUS_AGENT_LINK_KIND)
    .slice(0, WORKDIR_LINK_LIMIT)
    .flatMap((link) => {
      const resolution = resolveNexusLink(link, start);
      return resolution.state === "resolved" && resolution.kind === NEXUS_AGENT_LINK_KIND
        ? [{ link, resolution }]
        : [];
    });
  const read = await Promise.all(
    wanted.map(async ({ link, resolution }) => {
      const { member, gatewayUrl } = resolution;
      let rows: readonly NexusRuntime[];
      try {
        rows = await readRuntimes(member.agentId!);
      } catch {
        return null;
      }
      const own = Array.isArray(rows) ? rows.filter((row) => row?.agentId === member.agentId) : [];
      const runtime =
        own.find((row) => row.runtimeId === member.sessionId) ??
        own.find((row) => row.active === true) ??
        null;
      const path = runtime?.cwd;
      if (typeof path !== "string" || !path.startsWith("/")) return null;
      return { linkId: link.id, path, gatewayUrl };
    }),
  );
  const current = snapshot().status;
  const gateway = current?.connected ? current.gatewayUrl : null;
  return read.flatMap((row) =>
    row && row.gatewayUrl === gateway ? [{ linkId: row.linkId, path: row.path }] : [],
  );
}

const DM_LOST = "Nexus did not confirm the message; it may have been sent. Sending again is safe.";

function deliveryRefused(reason: string): ProjectCommentDeliveryResult {
  return { status: "refused", reason };
}

/**
 * The agent a comment goes to: the link's exact agentId in the roster of
 * the link's own connected Gateway (any presence: the bus holds a DM for an
 * offline agent). Names are labels only and never matched. Returns the
 * member, or the refusal in the Fleet's own words.
 */
function commentRecipient(
  link: ProjectIntegrationRuntimeLink,
  snapshot: NexusSnapshot,
): { member: NexusMember } | { refused: string } {
  if (link.kind !== NEXUS_AGENT_LINK_KIND) return { refused: "Only linked agents receive comments" };
  if (link.source === null || link.source === undefined) return { refused: UNRESOLVED_COPY };
  const status = snapshot.status;
  const gatewayUrl = status?.connected ? status.gatewayUrl : null;
  if (typeof gatewayUrl !== "string" || gatewayUrl.length === 0) return { refused: "Nexus is not connected" };
  if (link.source !== gatewayUrl) return { refused: "Linked on another Gateway" };
  const matches = visibleMembers(snapshot.members).filter((member) => member.agentId === link.target_id);
  if (matches.length === 0) return { refused: "Not on this Gateway" };
  return { member: matches[0]! };
}

/**
 * One comment delivery (C35/C40): resolve the link against the store (one
 * refresh when it does not resolve yet), then the operator's DM through the
 * backend. The backend's typed outcome passes through; a throw or an
 * unreadable answer may have sent, so it is `unknown`, never a receipt.
 */
export async function sendProjectNexusComment(
  ui: ProjectNexusUi,
  input: ProjectCommentDeliveryInput,
): Promise<ProjectCommentDeliveryResult> {
  if (!ui.sendAgentDm) return deliveryRefused("This Nexus build cannot send comments");
  let resolved = commentRecipient(input.link, ui.store.getSnapshot());
  if ("refused" in resolved && input.link.kind === NEXUS_AGENT_LINK_KIND && input.link.source) {
    try {
      await ui.store.refresh();
    } catch {
      // The re-read below decides with whatever the store now holds.
    }
    resolved = commentRecipient(input.link, ui.store.getSnapshot());
  }
  if ("refused" in resolved) return deliveryRefused(resolved.refused);
  let raw: unknown;
  try {
    raw = await ui.sendAgentDm({
      agentId: input.link.target_id,
      name: resolved.member.name,
      message: input.message,
      idempotencyKey: input.idempotencyKey,
      gatewayUrl: input.link.source!,
    });
  } catch {
    return { status: "unknown", reason: DM_LOST };
  }
  const answer = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (answer.status === "accepted") {
    return typeof answer.messageId === "string" && answer.messageId.trim()
      ? { status: "accepted", messageId: answer.messageId }
      : { status: "unknown", reason: DM_LOST };
  }
  if (answer.status === "refused" || answer.status === "unknown") {
    const reason = typeof answer.reason === "string" && answer.reason.trim() ? answer.reason : null;
    if (answer.status === "refused") return deliveryRefused(reason ?? "Nexus did not send the message");
    return { status: "unknown", reason: reason ?? DM_LOST };
  }
  return { status: "unknown", reason: DM_LOST };
}

export function createProjectNexusIntegrationBinding(
  ui: ProjectNexusUi,
): ProjectIntegrationBinding {
  return {
    Render: (props) => <ProjectNexusIntegrationView {...props} ui={ui} />,
    open: (input) => openProjectNexusLink(ui.store.getSnapshot(), input),
    // The plugin's existing roster store is the only source: no second
    // poller and no persisted live state. Refresh is the store's own
    // (deduplicated) refresh, on demand.
    fleet: {
      getSnapshot: (links) => projectNexusFleetRows(links, ui.store.getSnapshot()),
      subscribe: (listener) => ui.store.subscribe(listener),
      refresh: async (links) => {
        await ui.store.refresh();
        return projectNexusFleetRows(links, ui.store.getSnapshot());
      },
      // On demand only (the project page's branch list): the existing
      // per-agent runtime read, never a poller or a cache.
      workdirs: async (links) => {
        const backend = ui.ctx?.backend;
        if (!backend) return null;
        if (!ui.store.getSnapshot().status) await ui.store.refresh();
        return projectNexusAgentWorkdirs(links, ui.store.getSnapshot, async (agentId) => {
          const result = await backend.invoke<{ runtimes?: NexusRuntime[] }>("agent_runtimes", { agentId });
          return result?.runtimes ?? [];
        });
      },
    },
    sessionProvenance: (sessionIds) =>
      nexusSessionProvenance(ui.store.getSnapshot().members, sessionIds),
    // Lens comments to linked agents, as the operator (C35/C40).
    commentDelivery: {
      send: (input) => sendProjectNexusComment(ui, input),
    },
  };
}

type Notice = { tone: "status" | "alert"; text: string };

export function ProjectNexusIntegrationView({
  ui,
  mode,
  projectId,
  runtimeLinks,
  selectedId,
  onSelect,
  runtimeLinkActions,
}: ProjectIntegrationRenderProps & { ui: ProjectNexusUi }) {
  const snapshot = useSyncExternalStore(
    ui.store.subscribe,
    ui.store.getSnapshot,
    ui.store.getSnapshot,
  );
  const { agents, threads } = projectNexusLinks(runtimeLinks, snapshot, projectId);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [threadNotice, setThreadNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState(false);
  // The thread section has its own in-flight state, so an agent write never
  // relabels the thread control (and the other way round).
  const [threadPending, setThreadPending] = useState(false);

  useEffect(() => {
    if (!snapshot.status && !snapshot.loading) void ui.store.refresh();
  }, [snapshot.loading, snapshot.status, ui]);


  const remove = async (link: ProjectIntegrationRuntimeLink, label: string) => {
    if (!runtimeLinkActions || pending) return;
    setPending(true);
    setNotice(null);
    // One call per click; an unknown outcome is reported, never retried.
    const result = await runtimeLinkActions.remove({ id: link.id });
    setPending(false);
    setNotice(result.status === "committed" ? null : refusalNotice(result, "remove", label));
  };

  const removeThread = async (link: ProjectIntegrationRuntimeLink, label: string) => {
    if (!runtimeLinkActions || threadPending) return;
    setThreadPending(true);
    setThreadNotice(null);
    // One call per click; an unknown outcome is reported, never retried.
    const result = await runtimeLinkActions.remove({ id: link.id });
    setThreadPending(false);
    setThreadNotice(
      result.status === "committed" ? null : refusalNotice(result, "remove", label, "thread"),
    );
  };

  return (
    <div className="nx-project" data-mode={mode}>
      <div className="nx-project-columns">
        <section className="nx-project-section" aria-label="Linked agents">
          <span className="nx-project-section-title">Agents</span>
          {agents.length === 0 ? (
            <div className="nx-project-empty">No agents linked</div>
          ) : (
            <ul className="nx-project-link-list">
              {agents.map(({ link, resolution }) => (
                <LinkedAgentRow
                  key={link.id}
                  link={link}
                  resolution={resolution}
                  selected={selectedId === link.id}
                  onSelect={onSelect}
                  onRemove={
                    runtimeLinkActions && removableHere(link)
                      ? (label) => void remove(link, label)
                      : undefined
                  }
                  pending={pending}
                />
              ))}
            </ul>
          )}
          {runtimeLinkActions ? (
            <LinkAgentControl
              actions={runtimeLinkActions}
              linkedAgentIds={agents
                .filter(({ link }) => link.source !== null)
                .filter(({ link }) => link.source === snapshot.status?.gatewayUrl)
                .map(({ link }) => link.target_id)}
              pending={pending}
              setPending={setPending}
              setNotice={setNotice}
              snapshot={snapshot}
              ui={ui}
            />
          ) : null}
          {notice ? (
            <div className="nx-project-notice" data-tone={notice.tone} role={notice.tone}>
              {notice.text}
            </div>
          ) : null}
        </section>
        <section className="nx-project-section" aria-label="Linked threads">
          <span className="nx-project-section-title">Threads</span>
          {threads.length === 0 ? (
            <div className="nx-project-empty">No threads linked</div>
          ) : (
            // Selecting a resolved row asks the host to open the thread as its
            // own right-panel tab (C35 side target); the panel reads no history.
            <ul className="nx-project-link-list">
              {threads.map(({ link, resolution }) => (
                <LinkedThreadRow
                  key={link.id}
                  link={link}
                  resolution={resolution}
                  selected={selectedId === link.id}
                  onSelect={onSelect}
                  onRemove={
                    runtimeLinkActions && removableHere(link)
                      ? (label) => void removeThread(link, label)
                      : undefined
                  }
                  pending={threadPending}
                />
              ))}
            </ul>
          )}
          {runtimeLinkActions ? (
            <LinkThreadControl
              actions={runtimeLinkActions}
              linkedThreadNames={threads
                .filter(({ link }) => link.source !== null)
                .filter(({ link }) => link.source === snapshot.status?.gatewayUrl)
                .map(({ link }) => link.target_id)}
              pending={threadPending}
              setPending={setThreadPending}
              setNotice={setThreadNotice}
              snapshot={snapshot}
              ui={ui}
            />
          ) : null}
          {threadNotice ? (
            <div className="nx-project-notice" data-tone={threadNotice.tone} role={threadNotice.tone}>
              {threadNotice.text}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}

function resolutionText(resolution: NexusLinkResolution): string {
  if (resolution.state === "unresolved") return UNRESOLVED_COPY;
  if (resolution.state === "unavailable") return resolution.reason;
  if (resolution.kind === NEXUS_AGENT_LINK_KIND) return resolution.member.presence;
  const count = resolution.thread.members.length;
  return count === 1 ? "1 member" : `${count} members`;
}

function removableHere(link: ProjectIntegrationRuntimeLink): boolean {
  // The scoped remove only matches rows this integration stamped. Rows made
  // through the trusted Projects path are unstamped and always refuse, so
  // they get no Unlink control here (C35 Amendment 7.5); they stay listed.
  return (
    link.source !== null &&
    link.provider_id === NEXUS_PLUGIN_ID &&
    link.integration_id === NEXUS_INTEGRATION_ID
  );
}

function storedLabel(link: ProjectIntegrationRuntimeLink): string {
  const label = link.metadata?.label;
  return typeof label === "string" && label.trim() ? label : "Linked agent";
}

function LinkedOutsideNote() {
  return (
    <span className="nx-project-link-note" title="Linked outside this panel">
      <Link2 aria-hidden="true" className="nx-project-glyph" />
      <span className="nx-project-sr">Linked outside this panel</span>
    </span>
  );
}

function UnlinkButton({ label, pending, onRemove }: {
  label: string;
  pending: boolean;
  onRemove: (label: string) => void;
}) {
  return (
    <button
      type="button"
      className="nx-project-link-remove"
      aria-label={`Unlink ${label}`}
      title={`Unlink ${label}`}
      disabled={pending}
      onClick={() => onRemove(label)}
    >
      <X aria-hidden="true" className="nx-project-glyph" />
    </button>
  );
}

function LinkedAgentRow({
  link,
  resolution,
  selected,
  onSelect,
  onRemove,
  pending,
}: {
  link: ProjectIntegrationRuntimeLink;
  resolution: NexusLinkResolution;
  selected: boolean;
  onSelect(id: string): void;
  onRemove?: (label: string) => void;
  pending: boolean;
}) {
  const resolved =
    resolution.state === "resolved" && resolution.kind === NEXUS_AGENT_LINK_KIND
      ? resolution.member
      : null;
  // A resolved row shows the CURRENT name; the stored label is only for
  // rows that cannot be resolved.
  const label = resolved ? resolved.name : storedLabel(link);
  const stateText = resolutionText(resolution);
  const external = link.source !== null && link.provider_id === null;
  // An agent is its avatar, name and presence dot; words (the presence, a
  // reason it cannot be opened, "linked outside this panel") are the hover
  // and a visually hidden label, never inline text.
  const presence = resolved ? (isLivePresence(resolved.presence) ? "online" : "offline") : resolution.state;
  return (
    <li className="nx-project-link-row">
      {resolved ? (
        <button
          type="button"
          className="nx-project-link-main"
          aria-pressed={selected}
          aria-label={`${label}, ${stateText}`}
          title={stateText}
          onClick={() => onSelect(link.id)}
        >
          <Identicon name={label} className="nx-project-avatar" />
          <span className="nx-project-link-name">{label}</span>
          <span className="nx-project-presence" data-state={presence} aria-hidden="true" />
          <span className="nx-project-link-state nx-project-sr" data-state={presence}>
            {stateText}
          </span>
        </button>
      ) : (
        <div className="nx-project-link-main nx-project-link-unavailable" title={stateText}>
          <Identicon name={label} className="nx-project-avatar" />
          <span className="nx-project-link-name">{label}</span>
          <span className="nx-project-presence" data-state={resolution.state} aria-hidden="true" />
          <span className="nx-project-link-state nx-project-sr" data-state={resolution.state}>
            {stateText}
          </span>
        </div>
      )}
      {external && <LinkedOutsideNote />}
      {onRemove && <UnlinkButton label={label} pending={pending} onRemove={onRemove} />}
    </li>
  );
}

type AgentOption = { agentId: string; label: string };

function agentOptions(
  snapshot: NexusSnapshot,
  exclude: ReadonlySet<string>,
): AgentOption[] {
  // Only members carrying the durable Gateway identity are linkable; an id is
  // never derived from a name or a session id.
  const byAgent = new Map<string, NexusMember>();
  for (const member of visibleMembers(snapshot.members)) {
    const agentId = member.agentId;
    if (typeof agentId !== "string" || agentId.trim().length === 0) continue;
    if (exclude.has(agentId) || byAgent.has(agentId)) continue;
    byAgent.set(agentId, member);
  }
  const members = [...byAgent.entries()].sort(([, a], [, b]) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
  const nameCounts = new Map<string, number>();
  for (const [, member] of members) {
    nameCounts.set(member.name, (nameCounts.get(member.name) ?? 0) + 1);
  }
  return members.map(([agentId, member]) => ({
    agentId,
    label: (nameCounts.get(member.name) ?? 0) > 1 ? `${member.name} (${agentId})` : member.name,
  }));
}

function LinkAgentControl({
  actions,
  linkedAgentIds,
  pending,
  setPending,
  setNotice,
  snapshot,
  ui,
}: {
  actions: ProjectRuntimeLinkActions;
  linkedAgentIds: readonly string[];
  pending: boolean;
  setPending(pending: boolean): void;
  setNotice(notice: Notice | null): void;
  snapshot: NexusSnapshot;
  ui: ProjectNexusUi;
}) {
  const [choice, setChoice] = useState("");
  const reasonId = useId();
  const linked = useMemo(() => new Set(linkedAgentIds), [linkedAgentIds]);
  const options = agentOptions(snapshot, linked);
  const status = snapshot.status;
  const connected = status?.connected === true;
  const sourceProblem = connected ? gatewaySourceProblem(status?.gatewayUrl) : null;
  const disabledReason = !status
    ? "Checking the Nexus Gateway…"
    : !connected
      ? "Connect to a Nexus Gateway to link agents."
      : sourceProblem
        ? `This Gateway address can't be saved as a link source: ${sourceProblem}.`
        : options.length === 0
          ? "No other agents with a Gateway identity are on this Gateway."
          : null;
  const selected = options.some((option) => option.agentId === choice) ? choice : "";

  const link = async () => {
    if (pending || disabledReason || !selected) return;
    // Re-read the store at the click: the source and the label are the
    // CURRENT ones, and the raw source is checked again before any call.
    const current = ui.store.getSnapshot();
    const source = current.status?.connected ? current.status.gatewayUrl : null;
    const problem = gatewaySourceProblem(source);
    const member = visibleMembers(current.members).find((m) => m.agentId === selected);
    if (problem || typeof source !== "string") {
      setNotice({
        tone: "alert",
        text: `This Gateway address can't be saved as a link source: ${problem ?? "Nexus is not connected"}.`,
      });
      return;
    }
    if (!member) {
      setNotice({ tone: "alert", text: "That agent is no longer on this Gateway; nothing was saved." });
      return;
    }
    setPending(true);
    setNotice(null);
    // One call per click. An unknown outcome is reported, never retried.
    const result = await actions.add({
      kind: NEXUS_AGENT_LINK_KIND,
      source,
      targetId: selected,
      metadata: { label: member.name },
    });
    setPending(false);
    if (result.status === "committed") {
      setChoice("");
      setNotice({ tone: "status", text: `Linked ${member.name}.` });
      return;
    }
    setNotice(refusalNotice(result, "add", member.name));
  };

  // Why linking is unavailable is the row's hover and the button's
  // description (a visually hidden line), not a visible sentence.
  return (
    <div className="nx-project-link-agent">
      <div className="nx-project-link-agent-row" title={disabledReason ?? undefined}>
        {/* Nothing to choose while linking is off: the picker shows only when it can be used. */}
        {disabledReason ? null : (
          <select
            aria-label="Agent to link"
            className="nx-project-link-agent-select"
            disabled={pending}
            value={selected}
            onChange={(event) => setChoice(event.target.value)}
          >
            <option value="">Choose an agent</option>
            {options.map((option) => (
              <option key={option.agentId} value={option.agentId}>
                {option.label}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          className="nx-project-link-agent-button"
          disabled={Boolean(disabledReason) || pending || !selected}
          aria-describedby={disabledReason ? reasonId : undefined}
          onClick={() => void link()}
        >
          <Plus aria-hidden="true" className="nx-project-glyph" />
          {pending ? "Linking…" : "Link agent"}
        </button>
      </div>
      {disabledReason ? (
        <div id={reasonId} className="nx-project-link-agent-reason nx-project-sr">
          {disabledReason}
        </div>
      ) : null}
    </div>
  );
}

function storedThreadLabel(link: ProjectIntegrationRuntimeLink): string {
  // The thread's name is its display title; a row made outside this panel
  // may carry no label, and then the stored name is shown.
  const label = link.metadata?.label;
  return typeof label === "string" && label.trim() ? label : link.target_id;
}

function LinkedThreadRow({
  link,
  resolution,
  selected,
  onSelect,
  onRemove,
  pending,
}: {
  link: ProjectIntegrationRuntimeLink;
  resolution: NexusLinkResolution;
  selected: boolean;
  onSelect(id: string): void;
  onRemove?: (label: string) => void;
  pending: boolean;
}) {
  const resolved =
    resolution.state === "resolved" && resolution.kind === NEXUS_THREAD_LINK_KIND
      ? resolution.thread
      : null;
  const label = `#${resolved ? resolved.name : storedThreadLabel(link)}`;
  const stateText = resolutionText(resolution);
  const external = link.source !== null && link.provider_id === null;
  return (
    <li className="nx-project-link-row">
      {resolved ? (
        <button
          type="button"
          className="nx-project-link-main"
          aria-pressed={selected}
          aria-label={`${label}, ${stateText}`}
          title={`${label}, ${stateText}`}
          onClick={() => onSelect(link.id)}
        >
          <span className="nx-project-link-name">{label}</span>
          <span className="nx-project-member-count" aria-hidden="true">
            <Users className="nx-project-glyph" />
            {resolved.members.length}
          </span>
          {external && <LinkedOutsideNote />}
        </button>
      ) : (
        <div className="nx-project-link-main nx-project-link-unavailable" title={`${label}, ${stateText}`}>
          <span className="nx-project-link-name">{label}</span>
          <span className="nx-project-presence" data-state={resolution.state} aria-hidden="true" />
          <span className="nx-project-link-state nx-project-sr">
            {stateText}
          </span>
          {external && <LinkedOutsideNote />}
        </div>
      )}
      {onRemove && <UnlinkButton label={label} pending={pending} onRemove={onRemove} />}
    </li>
  );
}

/** The picker filter appears only above this many threads. */
const THREAD_FILTER_THRESHOLD = 8;

function threadOptions(snapshot: NexusSnapshot, exclude: ReadonlySet<string>): string[] {
  // Names only: the name is the thread's only Gateway identifier, and the
  // Gateway keeps names unique.
  const names = new Set<string>();
  for (const thread of snapshot.threads) {
    if (typeof thread.name !== "string" || thread.name.trim().length === 0) continue;
    if (!exclude.has(thread.name)) names.add(thread.name);
  }
  return [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

function LinkThreadControl({
  actions,
  linkedThreadNames,
  pending,
  setPending,
  setNotice,
  snapshot,
  ui,
}: {
  actions: ProjectRuntimeLinkActions;
  linkedThreadNames: readonly string[];
  pending: boolean;
  setPending(pending: boolean): void;
  setNotice(notice: Notice | null): void;
  snapshot: NexusSnapshot;
  ui: ProjectNexusUi;
}) {
  const [choice, setChoice] = useState("");
  const [filter, setFilter] = useState("");
  const linked = useMemo(() => new Set(linkedThreadNames), [linkedThreadNames]);
  const all = threadOptions(snapshot, linked);
  const filtering = all.length > THREAD_FILTER_THRESHOLD;
  const needle = filtering ? filter.trim().toLocaleLowerCase() : "";
  const options = needle ? all.filter((name) => name.toLocaleLowerCase().includes(needle)) : all;
  const status = snapshot.status;
  const connected = status?.connected === true;
  const sourceProblem = connected ? gatewaySourceProblem(status?.gatewayUrl) : null;
  // The Gateway-level reasons are already shown once by the agent control
  // above; here they only disable the control (and explain on hover).
  const gatewayReason = !status
    ? "Checking the Nexus Gateway…"
    : !connected
      ? "Connect to a Nexus Gateway to link threads."
      : sourceProblem
        ? `This Gateway address can't be saved as a link source: ${sourceProblem}.`
        : null;
  const listReason =
    gatewayReason === null && all.length === 0 ? "No other threads on this Gateway." : null;
  const disabled = Boolean(gatewayReason || listReason);
  const selected = options.includes(choice) ? choice : "";

  const link = async () => {
    if (pending || disabled || !selected) return;
    // Re-read the store at the click: the source and the thread are the
    // CURRENT ones, and the raw source is checked again before any call.
    const current = ui.store.getSnapshot();
    const source = current.status?.connected ? current.status.gatewayUrl : null;
    const problem = gatewaySourceProblem(source);
    if (problem || typeof source !== "string") {
      setNotice({
        tone: "alert",
        text: `This Gateway address can't be saved as a link source: ${problem ?? "Nexus is not connected"}.`,
      });
      return;
    }
    if (!current.threads.some((thread) => thread.name === selected)) {
      setNotice({ tone: "alert", text: "That thread is no longer on this Gateway; nothing was saved." });
      return;
    }
    setPending(true);
    setNotice(null);
    // One call per click. An unknown outcome is reported, never retried.
    const result = await actions.add({
      kind: NEXUS_THREAD_LINK_KIND,
      source,
      targetId: selected,
      metadata: { label: selected },
    });
    setPending(false);
    if (result.status === "committed") {
      setChoice("");
      setFilter("");
      setNotice({ tone: "status", text: `Linked #${selected}.` });
      return;
    }
    setNotice(refusalNotice(result, "add", `#${selected}`, "thread"));
  };

  return (
    <div className="nx-project-link-agent" title={gatewayReason ?? undefined}>
      {filtering ? (
        <input
          type="search"
          aria-label="Filter threads"
          placeholder="Filter"
          className="nx-project-link-agent-select"
          disabled={disabled || pending}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      ) : null}
      <div className="nx-project-link-agent-row">
        <select
          aria-label="Thread to link"
          className="nx-project-link-agent-select"
          disabled={disabled || pending}
          value={selected}
          onChange={(event) => setChoice(event.target.value)}
        >
          <option value="">Choose a thread</option>
          {options.map((name) => (
            <option key={name} value={name}>
              {`#${name}`}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="nx-project-link-agent-button"
          disabled={disabled || pending || !selected}
          onClick={() => void link()}
        >
          {pending ? "Linking…" : "Link thread"}
        </button>
      </div>
      {listReason ? <div className="nx-project-link-agent-reason">{listReason}</div> : null}
    </div>
  );
}

function refusalNotice(
  result: Exclude<RuntimeLinkResult, { status: "committed" }>,
  op: "add" | "remove",
  label: string,
  noun: "agent" | "thread" = "agent",
): Notice {
  const nothing = op === "add" ? "nothing was saved" : "nothing was removed";
  switch (result.code) {
    case "owner_conflict":
      return {
        tone: "alert",
        text: `This ${noun} is already linked to this project from somewhere else; nothing was changed.`,
      };
    case "not_found":
      return {
        tone: "alert",
        text: "This link was not created here and can't be removed from this panel.",
      };
    case "invalid":
      return { tone: "alert", text: `Projects refused the link as invalid; ${nothing}.` };
    case "unavailable":
      return { tone: "alert", text: `Projects is unavailable; ${nothing}.` };
    case "kind_not_declared":
      return { tone: "alert", text: `This panel is not allowed to link ${noun}s; ${nothing}.` };
    case "retired":
      return result.committed
        ? {
            tone: "status",
            text:
              op === "add"
                ? "The link was saved, but this view closed before the result returned."
                : `${label} was unlinked, but this view closed before the result returned.`,
          }
        : {
            tone: "alert",
            text:
              op === "add"
                ? "This view closed before the link was sent; nothing was saved."
                : "This view closed before the request was sent; nothing was removed.",
          };
    case "unknown":
      return { tone: "alert", text: "Outcome unknown, not retried." };
  }
}

function nexusSessionProvenance(
  members: readonly NexusMember[],
  sessionIds: readonly string[],
): ReadonlySet<string> {
  const requested = new Set(sessionIds);
  return new Set(
    members
      .map((member) => member.sessionId)
      .filter((sessionId) => requested.has(sessionId)),
  );
}
