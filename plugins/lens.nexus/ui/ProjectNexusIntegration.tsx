import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type {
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
  isLivePresence,
  visibleMembers,
  type NexusMember,
  type NexusThread,
} from "./model";
import type { NexusSnapshot } from "./store";

// Project runtime links (contract C35, docs/contracts/project-runtime-link-port.md).
//
// A link is (project, kind, source, target). For Nexus, `source` is the
// connected `status.gatewayUrl` exactly as the store reports it, and:
// - `nexus-agent`: target = the agent's durable Gateway identity (`agentId`).
//   The saved link is agent-level. Open resolves that exact agentId in the
//   CURRENT roster of the SAME source and captures its then-current session.
//   Names are labels only and never used for matching.
// - `nexus-thread`: target = the thread name. Display and open are matched on
//   the same source at render/dispatch time, but the thread conversation and
//   its history reads are NOT source-fenced end to end yet (that needs the
//   Python backend). So this panel deliberately offers no "Link thread"
//   control; thread linking is the next slice.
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
    const thread = snapshot.threads.find((candidate) => candidate.name === link.target_id);
    if (!thread) return { state: "unavailable", reason: "Not on this Gateway" };
    return { state: "resolved", kind: NEXUS_THREAD_LINK_KIND, thread, gatewayUrl };
  }
  return { state: "unavailable", reason: "Not a Nexus link" };
}

/** This project's Nexus links, resolved; threads newest first. */
export function projectNexusLinks(
  runtimeLinks: readonly ProjectIntegrationRuntimeLink[],
  snapshot: NexusSnapshot,
  projectId: string,
): { agents: ProjectNexusLinkEntry[]; threads: ProjectNexusLinkEntry[] } {
  const entries = runtimeLinks
    .filter((link) => link.project_id === projectId && isNexusLinkKind(link.kind))
    .map((link) => ({ link, resolution: resolveNexusLink(link, snapshot) }));
  const threadTime = (entry: ProjectNexusLinkEntry) =>
    entry.resolution.state === "resolved" && entry.resolution.kind === NEXUS_THREAD_LINK_KIND
      ? (entry.resolution.thread.lastAt ?? 0)
      : Number.NEGATIVE_INFINITY;
  return {
    agents: entries.filter((entry) => entry.link.kind === NEXUS_AGENT_LINK_KIND),
    threads: entries
      .filter((entry) => entry.link.kind === NEXUS_THREAD_LINK_KIND)
      .sort((a, b) => threadTime(b) - threadTime(a)),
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
  if (resolution.state !== "resolved") return home;
  if (resolution.kind === NEXUS_AGENT_LINK_KIND) {
    const { member, gatewayUrl } = resolution;
    return {
      extensionId: NEXUS_PLUGIN_ID,
      surfaceId: "nexus-conversation",
      params: {
        mode: "session",
        target: member.name,
        agentId: member.agentId!,
        sessionId: member.sessionId,
        gatewayUrl,
        projectId: input.projectId,
      },
    };
  }
  return {
    extensionId: NEXUS_PLUGIN_ID,
    surfaceId: "nexus-conversation",
    params: { mode: "thread", target: resolution.thread.name, projectId: input.projectId },
  };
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
        return { linkId: link.id, label: storedLabel(link), state: "unresolved", detail: UNRESOLVED_COPY };
      }
      if (resolution.state === "unavailable") {
        return { linkId: link.id, label: storedLabel(link), state: "unavailable", detail: resolution.reason };
      }
      if (resolution.kind !== NEXUS_AGENT_LINK_KIND) {
        return { linkId: link.id, label: storedLabel(link), state: "unavailable" };
      }
      const { member } = resolution;
      const work = member.currentWork?.trim();
      if (isLivePresence(member.presence)) {
        return { linkId: link.id, label: member.name, state: "online", ...(work ? { detail: work } : {}) };
      }
      if (member.presence === "offline") {
        return { linkId: link.id, label: member.name, state: "offline" };
      }
      return {
        linkId: link.id,
        label: member.name,
        state: "unavailable",
        detail: `Presence ${member.presence || "unknown"}`,
      };
    });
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
    },
    sessionProvenance: (sessionIds) =>
      nexusSessionProvenance(ui.store.getSnapshot().members, sessionIds),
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
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!snapshot.status && !snapshot.loading) void ui.store.refresh();
  }, [snapshot.loading, snapshot.status, ui]);

  // The preview follows the selected LINK only. No fallback to a first or
  // same-named thread (C35 Amendment 5).
  const selectedThread = threads.find(
    (entry) => entry.link.id === selectedId && entry.resolution.state === "resolved",
  );
  const previewName =
    selectedThread?.resolution.state === "resolved" &&
    selectedThread.resolution.kind === NEXUS_THREAD_LINK_KIND
      ? selectedThread.resolution.thread.name
      : null;

  const remove = async (link: ProjectIntegrationRuntimeLink, label: string) => {
    if (!runtimeLinkActions || pending) return;
    setPending(true);
    setNotice(null);
    // One call per click; an unknown outcome is reported, never retried.
    const result = await runtimeLinkActions.remove({ id: link.id });
    setPending(false);
    setNotice(result.status === "committed" ? null : refusalNotice(result, "remove", label));
  };

  return (
    <div className="nx-project" data-mode={mode}>
      <section className="nx-project-section" aria-label="Linked agents">
        <span className="nx-project-section-title">Agents</span>
        {agents.length === 0 ? (
          <div className="nx-project-empty">No Nexus agents are linked to this project.</div>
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
          <div className="nx-project-empty">No Nexus threads are linked to this project.</div>
        ) : (
          <div className="nx-project-thread-list">
            {threads.map(({ link, resolution }) =>
              resolution.state === "resolved" && resolution.kind === NEXUS_THREAD_LINK_KIND ? (
                <button
                  key={link.id}
                  type="button"
                  aria-pressed={selectedId === link.id}
                  onClick={() => onSelect(link.id)}
                >
                  <span>{resolution.thread.name}</span>
                  {mode === "expanded" ? <span>{resolution.thread.members.length}</span> : null}
                </button>
              ) : (
                <div key={link.id} className="nx-project-link-unavailable">
                  <span>{link.target_id}</span>
                  <span className="nx-project-link-state" data-state={resolution.state}>
                    {resolutionText(resolution)}
                  </span>
                </div>
              ),
            )}
          </div>
        )}
        {mode === "expanded" && previewName ? (
          <ThreadPreview ui={ui} name={previewName} snapshot={snapshot} />
        ) : null}
      </section>
    </div>
  );
}

function resolutionText(resolution: NexusLinkResolution): string {
  if (resolution.state === "unresolved") return UNRESOLVED_COPY;
  if (resolution.state === "unavailable") return resolution.reason;
  return resolution.kind === NEXUS_AGENT_LINK_KIND ? resolution.member.presence : "";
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
  return (
    <li className="nx-project-link-row">
      {resolved ? (
        <button
          type="button"
          className="nx-project-link-main"
          aria-pressed={selected}
          aria-label={`${label}, ${stateText}`}
          onClick={() => onSelect(link.id)}
        >
          <span className="nx-project-link-name">{label}</span>
          <span
            className="nx-project-link-state"
            data-state={isLivePresence(resolved.presence) ? "online" : "offline"}
          >
            {stateText}
          </span>
        </button>
      ) : (
        <div className="nx-project-link-main nx-project-link-unavailable">
          <span className="nx-project-link-name">{label}</span>
          <span className="nx-project-link-state" data-state={resolution.state}>
            {stateText}
          </span>
        </div>
      )}
      {external ? <span className="nx-project-link-note">Linked outside this panel</span> : null}
      {onRemove ? (
        <button
          type="button"
          className="nx-project-link-remove"
          aria-label={`Unlink ${label}`}
          disabled={pending}
          onClick={() => onRemove(label)}
        >
          Unlink
        </button>
      ) : null}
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

  return (
    <div className="nx-project-link-agent">
      <div className="nx-project-link-agent-row">
        <select
          aria-label="Agent to link"
          className="nx-project-link-agent-select"
          disabled={Boolean(disabledReason) || pending}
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
        <button
          type="button"
          className="nx-project-link-agent-button"
          disabled={Boolean(disabledReason) || pending || !selected}
          onClick={() => void link()}
        >
          {pending ? "Linking…" : "Link agent"}
        </button>
      </div>
      {disabledReason ? <div className="nx-project-link-agent-reason">{disabledReason}</div> : null}
    </div>
  );
}

function refusalNotice(
  result: Exclude<RuntimeLinkResult, { status: "committed" }>,
  op: "add" | "remove",
  label: string,
): Notice {
  const nothing = op === "add" ? "nothing was saved" : "nothing was removed";
  switch (result.code) {
    case "owner_conflict":
      return {
        tone: "alert",
        text: "This agent is already linked to this project from somewhere else; nothing was changed.",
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
      return { tone: "alert", text: `This panel is not allowed to link agents; ${nothing}.` };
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

function ThreadPreview({
  ui,
  name,
  snapshot,
}: {
  ui: ProjectNexusUi;
  name: string;
  snapshot: NexusSnapshot;
}) {
  const [messages, setMessages] = useState<readonly ProjectThreadMessage[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const conversationRevision = snapshot.conversationRevisions[`thread:${name}`] ?? 0;

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    void ui.conversationRows("thread", name).then(
      (rows) => {
        if (!cancelled) setMessages(dedupeProjectThreadMessages(rows));
      },
      (error) => {
        if (!cancelled) setLoadError(String(error));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [conversationRevision, name, ui]);

  return (
    <div className="nx-project-thread-conversation" aria-label={name}>
      {loadError && <div role="alert">{loadError}</div>}
      {messages.map((message) => (
        <article key={message.key}>
          <header>{message.author}</header>
          <p>{message.body}</p>
        </article>
      ))}
    </div>
  );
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
