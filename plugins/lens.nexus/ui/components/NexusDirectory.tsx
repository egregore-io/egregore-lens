import { useState } from "react";
import { useQuietLayout } from "@/lib/lensTheme";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  ListTodo,
  MessageCircle,
  Plus,
} from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import type { NexusUi } from "../runtime";
import {
  avatarForMember,
  isRosterCurrentForAuthority,
  type NexusSnapshot,
} from "../store";
import {
  isRemoteMember,
  machineSubagentsFromSnapshot,
  remoteNodeOf,
  visibleMembers,
  harnessLabel,
  type NexusMember,
} from "../model";
import { Identicon } from "../identicon";
import { formatRelativeSeen } from "../linksApi";
import { findExactRuntimeForMember } from "./CompactingStrip";
import { HarnessMark } from "./HarnessMark";
import { GatewayOfflineMark } from "./StatusBanner";
import { memberBinding as binding } from "./AgentActionsMenu";
import { finishedLabel, useFinishedSubagents } from "./FinishedSubagents";
import { AgentProfile } from "./AgentProfile";
import {
  DetailPage,
  ListRow,
  PageHeader,
  Panel,
  SearchField,
  StatePanel,
  StatusPill,
  agentStatus,
  sessionStatus,
} from "./kit";
import "../nexusDirectory.css";

/** The member a profile-style page is bound to: the exact agent and session
 * ids (and node) on the Gateway the page was opened on. */
export function memberFromParams(
  snapshot: NexusSnapshot,
  params: Record<string, unknown>,
): NexusMember | null {
  if (
    params.gatewayUrl !== snapshot.status?.gatewayUrl ||
    !isRosterCurrentForAuthority(snapshot)
  )
    return null;
  return (
    visibleMembers(snapshot.members).find(
      (m) =>
        !!m.agentId &&
        m.agentId === params.agentId &&
        m.sessionId === params.sessionId &&
        (remoteNodeOf(m) ?? "") === (params.node ?? ""),
    ) ?? null
  );
}

/** Open one of the agent pages (profile, actions, session controls, memory)
 * on the member's exact binding. */
export function openAgentPage(ui: NexusUi, view: string, m: NexusMember) {
  const gatewayUrl = ui.store.getSnapshot().status?.gatewayUrl;
  if (!gatewayUrl || !m.agentId) return;
  ui.ctx.nav.openSurface(
    "nexus",
    { view, gatewayUrl, ...binding(m) },
    { title: "Nexus" },
  );
}

export function openProfile(ui: NexusUi, m: NexusMember) {
  const gatewayUrl = ui.store.getSnapshot().status?.gatewayUrl;
  if (!gatewayUrl || !m.agentId) return;
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "profile", gatewayUrl, ...binding(m) },
    { title: "Nexus" },
  );
}

type Props = { ui: NexusUi; snapshot: NexusSnapshot };

export function Avatar({ m, snapshot }: { m: NexusMember; snapshot: NexusSnapshot }) {
  return (
    <span className="nx-agent-av">
      <Identicon name={avatarForMember(m, snapshot.avatars).seed} />
    </span>
  );
}

/** The project a member works in, from its Lens metadata. The runtime
 * folder is not a project (agents run in their own session folders). */
export function memberProject(m: NexusMember): string | null {
  return m.project?.trim() || null;
}


export function sessionRows(snapshot: NexusSnapshot) {
  const members = visibleMembers(snapshot.members);
  const rows = members
    .filter((m) => m.sessionId)
    .map((m) => ({
      member: m,
      runtime: findExactRuntimeForMember(snapshot.runtimes, m),
      ended: false,
    }));
  for (const r of snapshot.runtimes ?? []) {
    if (!r.agentId || !r.runtimeId || (!r.stoppedAt && r.active !== false))
      continue;
    const owner = members.find(
      (m) =>
        m.agentId === r.agentId &&
        remoteNodeOf(m) === remoteNodeOf(r) &&
        isRemoteMember(m) === Boolean(r.remote || remoteNodeOf(r)),
    );
    if (owner && owner.sessionId !== r.runtimeId)
      rows.push({
        member: {
          ...owner,
          sessionId: r.runtimeId,
          currentWork: null,
          presence: "offline",
        },
        runtime: r,
        ended: true,
      });
  }
  return rows;
}

function Sessions({ ui, snapshot }: Props) {
  const [query, set] = useState("");
  const offline = Boolean(snapshot.gatewayOffline);
  const all = sessionRows(snapshot);
  const q = query.toLowerCase().trim();
  const rows = all.filter(({ member: m, runtime: r }) =>
    [
      m.name,
      m.project,
      m.agent,
      m.currentWork,
      r?.cwd,
      r?.model,
      harnessLabel(m.agent),
    ].some((v) => v?.toLowerCase().includes(q)),
  );
  return (
    <>
      <PageHeader
        title="Sessions"
        subtitle="Return to a conversation or inspect its context."
        actions={
          <Button
            variant="primary"
            disabled={offline || !snapshot.status?.writeAuthenticated}
            onClick={() => ui.ctx.nav.openSurface("nexus", { view: "new-agent" }, { title: "Nexus" })}
          >
            <Plus size={15} aria-hidden="true" />
            New session
          </Button>
        }
      />
      <SearchField
        label="Search sessions"
        placeholder="Find an agent, task or harness…"
        value={query}
        onChange={set}
      />
      <Panel data-testid="nexus-sessions">
        {rows.map(({ member: m, runtime: r, ended }) => {
          const when = r?.stoppedAt ?? r?.lastHeartbeat ?? r?.startedAt;
          const status = sessionStatus({
            presence: m.presence,
            ended,
            gatewayOffline: offline,
          });
          const project = memberProject(m);
          return (
            <ListRow
              key={JSON.stringify(binding(m))}
              onClick={() => ui.openAgentSession(m.name, binding(m))}
              leading={<Avatar m={m} snapshot={snapshot} />}
              title={`${m.name} · ${m.currentWork?.trim() || (ended ? "Ended session" : "Available")}`}
              subtitle={
                <>
                  <HarnessMark harness={m.agent} />
                  {[project ? `/ ${project}` : null, when ? formatRelativeSeen(when, Date.now(), "words") : null]
                    .filter(Boolean)
                    .join(" · ")}
                </>
              }
              trailing={<StatusPill tone={status.tone}>{status.label}</StatusPill>}
            />
          );
        })}
        {!rows.length &&
          (snapshot.loading && !all.length ? (
            <StatePanel tone="loading" title="Loading sessions…" />
          ) : q ? (
            <StatePanel title="No matching sessions" body="Try another agent, task or harness." />
          ) : (
            <StatePanel
              title="No sessions yet"
              body="Launch an agent to start a session."
            />
          ))}
      </Panel>
    </>
  );
}

function Activity({ ui, snapshot }: Props) {
  const items = machineSubagentsFromSnapshot(snapshot);
  const [id, set] = useState("");
  const key = (t: (typeof items)[number]) =>
    JSON.stringify([t.parentAgentId, t.parentSessionId, t.id]);
  const selected = items.find((t) => key(t) === id) ?? items[0];
  const parentOf = (t: (typeof items)[number] | undefined) =>
    t?.parentAgentId
      ? visibleMembers(snapshot.members).find(
          (m) =>
            !isRemoteMember(m) &&
            m.agentId === t.parentAgentId &&
            m.sessionId === t.parentSessionId,
        )
      : undefined;
  const parent = parentOf(selected);
  const parents = new Set(items.map((t) => t.parentAgent ?? t.parentAgentId));
  // Finished tasks come per parent session: the running parents, or every
  // session on this machine when nothing is running.
  const localSessions = visibleMembers(snapshot.members).filter(
    (m) => !isRemoteMember(m) && m.sessionId,
  );
  const sessionIds = snapshot.gatewayOffline
    ? []
    : items.length
      ? items.map((t) => t.parentSessionId ?? "")
      : localSessions.slice(0, 12).map((m) => m.sessionId!);
  const finished = useFinishedSubagents(ui, sessionIds);
  const finishedParent = (sessionId: string, agentId?: string | null) =>
    localSessions.find(
      (m) => m.sessionId === sessionId && (!agentId || m.agentId === agentId),
    );
  const count = items.length;
  const subtitle = !count
    ? snapshot.gatewayOffline
      ? "Reconnect to see delegated tasks."
      : "No delegated tasks are running."
    : `${count === 1 ? "One task is" : `${count} tasks are`} running${
        parents.size === 1 && selected?.parentAgent
          ? ` under ${selected.parentAgent}`
          : ""
      }.`;
  return (
    <>
      <PageHeader
        title="Agent activity"
        subtitle={subtitle}
        actions={
          parent ? (
            <Button
              variant="outline"
              onClick={() => ui.openAgentSession(parent.name, binding(parent))}
            >
              <ArrowUpRight size={15} aria-hidden="true" />
              Parent session
            </Button>
          ) : null
        }
      />
      <div className="nx-split">
        <Panel title="Delegated tasks" data-testid="nexus-activity-tasks">
          {items.map((t) => (
            <ListRow
              key={key(t)}
              selected={selected === t}
              onClick={() => {
                set(key(t));
                const p = parentOf(t);
                if (p) ui.openAgentBrief(p.name, binding(p));
              }}
              leading={<ListTodo size={17} aria-hidden="true" />}
              title={t.task || t.who}
              subtitle={[
                t.task ? t.who : null,
                `Started ${formatRelativeSeen(t.startedAt, Date.now(), "words")?.toLowerCase()}`,
              ]
                .filter(Boolean)
                .join(" · ")}
              trailing={<StatusPill tone="good">Running</StatusPill>}
            />
          ))}
          {!count && (
            <StatePanel
              title={snapshot.gatewayOffline ? "Nexus is offline" : "Nothing running"}
              body={subtitle}
            />
          )}
          {finished ? (
            finished.map((t) => {
              const p = finishedParent(t.parentSessionId, t.parentAgentId);
              return (
                <ListRow
                  key={`${t.parentSessionId}:${t.id}`}
                  testId="nexus-activity-finished"
                  onClick={p ? () => ui.openAgentBrief(p.name, binding(p)) : undefined}
                  leading={<Check size={17} aria-hidden="true" />}
                  title={t.label}
                  subtitle={[
                    t.summary,
                    `Finished ${formatRelativeSeen(Date.parse(t.finishedAt), Date.now(), "words")?.toLowerCase()}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  trailing={<StatusPill>{finishedLabel(t.status)}</StatusPill>}
                />
              );
            })
          ) : (
            <ListRow
              className="nx-unavailable-row"
              testId="nexus-activity-finished-unavailable"
              leading={<Check size={17} aria-hidden="true" />}
              title="Finished tasks"
              subtitle="Not available yet. Nexus does not keep finished delegated tasks."
            />
          )}
        </Panel>
        <Panel title="Parent agent">
          {parent ? (
            <>
              <ListRow
                onClick={() => openProfile(ui, parent)}
                leading={<Avatar m={parent} snapshot={snapshot} />}
                title={parent.name}
                subtitle={
                  <>
                    <HarnessMark harness={parent.agent} />
                    {memberProject(parent)}
                  </>
                }
                trailing={
                  <StatusPill tone={parent.presence === "busy" ? "strong" : "default"}>
                    {parent.presence === "busy" ? "Working" : agentStatus(parent.presence).label}
                  </StatusPill>
                }
              />
              <ListRow
                chevron
                onClick={() => ui.openAgentSession(parent.name, binding(parent))}
                leading={<MessageCircle size={17} aria-hidden="true" />}
                title="Open conversation"
                subtitle={`Ask ${parent.name} about this work`}
              />
            </>
          ) : (
            <StatePanel
              title={selected?.parentAgent || "No parent selected"}
              body={
                selected
                  ? "This parent session is not on this machine."
                  : "Choose a delegated task to see who started it."
              }
            />
          )}
        </Panel>
      </div>
    </>
  );
}

export function NexusDirectory({
  ui,
  snapshot,
  params,
}: Props & { params: Record<string, unknown> }) {
  const deco = useQuietLayout();
  const profile = params.view === "profile";
  const m = profile && memberFromParams(snapshot, params);
  if (profile && m && deco) {
    return (
      <div className="nx-agent-page-host" data-testid="nexus-page-profile">
        <AgentProfile
          key={m.agentId || m.sessionId || m.name}
          ui={ui}
          snapshot={snapshot}
          member={m}
          initialTab={params.tab}
          initialItem={params.item}
          initialGroup={params.group}
          initialFrom={params.from}
        />
      </div>
    );
  }
  return (
    <DetailPage data-testid={`nexus-page-${String(params.view)}`}>
      {snapshot.gatewayOffline && (
        <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
      )}
      {profile ? (
        m ? (
          <AgentProfile
            key={m.agentId || m.sessionId || m.name}
            ui={ui}
            snapshot={snapshot}
            member={m}
            initialTab={params.tab}
            initialItem={params.item}
          />
        ) : (
          <StatePanel
            tone={snapshot.loading ? "loading" : "empty"}
            title={snapshot.loading ? "Loading profile…" : "Profile unavailable"}
            body={
              snapshot.loading
                ? undefined
                : "This session is no longer available. Select the agent again."
            }
            actions={
              <Button
                variant="outline"
                onClick={() =>
                  ui.ctx.nav.openSurface("nexus", { view: "agents" }, { title: "Nexus" })
                }
              >
                All agents
                <ChevronRight size={15} aria-hidden="true" />
              </Button>
            }
          />
        )
      ) : params.view === "sessions" ? (
        <Sessions ui={ui} snapshot={snapshot} />
      ) : (
        <Activity ui={ui} snapshot={snapshot} />
      )}
    </DetailPage>
  );
}
