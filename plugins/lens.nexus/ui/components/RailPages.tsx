// rail pages and sheets: Filter agents, channel actions, and linked
// machine actions. Real rail state (shared prefs), real thread and link ops.
import { useState } from "react";
import {
  Archive,
  Hash,
  Link2,
  MessageCircle,
  Monitor,
  PanelLeft,
  Pencil,
  Unlink,
  Users,
} from "lucide-react";
import { Button, Input, Select } from "@/ui/design/primitives/controls";
import { FormField } from "@/ui/design/patterns/forms";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import {
  filterAndSortMembers,
  harnessKind,
  harnessLabel,
  remoteNodeOf,
  agentMembers,
  type AgentRailFilter,
  type NexusMember,
} from "../model";
import { useAgentRailFilter, useRemoteRailPrefs } from "../railPrefs";
import {
  remoteRailView,
  setRemoteHideAll,
  setRemoteNodeHidden,
  showRemoteAgent,
  type RemoteRailPrefs,
} from "../railRemoteGroups";
import { createPeerLinksApi } from "../linksApi";
import { agentMenuAuthorityKey } from "./AgentContextMenu";
import { formatNewChannelError } from "./NewChannelModal";
import { HarnessMark } from "./HarnessMark";
import { GatewayOfflineMark } from "./StatusBanner";
import { Avatar } from "./NexusDirectory";
import { AgentActionsMenu, memberBinding } from "./AgentActionsMenu";
import { findExactRuntimeForMember } from "./CompactingStrip";
import {
  ActionSheet,
  DetailPage,
  ListRow,
  PageHeader,
  Panel,
  StatePanel,
  StatusPill,
  agentStatus,
} from "./kit";

const PRESENCE: readonly [AgentRailFilter["presence"], string][] = [
  ["all", "Everyone"],
  ["busy", "Working"],
  ["online", "Online"],
  ["idle", "Idle"],
];

export function FilterAgentsView({ ui }: { ui: NexusUi }) {
  const snapshot = useNexusSnapshot(ui.store);
  const offline = Boolean(snapshot.gatewayOffline);
  const [filter, update] = useAgentRailFilter(ui.ctx.storage);
  const [remotePrefs, updateRemote] = useRemoteRailPrefs(ui.ctx.storage);
  const members = agentMembers(snapshot.members, snapshot.runtimes);
  const harnesses: string[] = [
    ...new Set<string>(
      members
        .map((m) => harnessKind(m.agent))
        .filter((k) => k !== "human" && k !== "other"),
    ),
  ];
  if (filter.harness !== "all" && !harnesses.includes(filter.harness))
    harnesses.push(filter.harness);
  const matching = filterAndSortMembers(members, filter, snapshot.runtimes);
  const authority = agentMenuAuthorityKey(snapshot, { requireGateway: true });
  const gateway = authority ? snapshot.status?.gatewayUrl?.trim() || null : null;
  const view = remoteRailView(remotePrefs, gateway);
  const hasRemote = members.some((m) => Boolean(remoteNodeOf(m)));
  const showRemote =
    hasRemote ||
    view.hideAll ||
    view.hiddenNodes.length > 0 ||
    view.hiddenAgents.length > 0;
  // Node and agent restores bind only to the roster they were drawn from.
  const writeRemote = (
    change: (prev: RemoteRailPrefs, bucket: string) => RemoteRailPrefs,
  ) => {
    if (!authority || !gateway) return;
    if (agentMenuAuthorityKey(ui.store.getSnapshot(), { requireGateway: true }) !== authority)
      return;
    updateRemote((prev) => change(prev, gateway));
  };
  const unread = ui.unread;
  return (
    <DetailPage data-testid="nexus-filters">
      {offline && <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />}
      <PageHeader
        title="Filter agents"
        actions={
          <Button
            variant="outline"
            onClick={() => ui.ctx.nav.openSurface("nexus", {}, { title: "Nexus" })}
          >
            <PanelLeft size={15} aria-hidden="true" />
            Return to rail
          </Button>
        }
      />
      <div className="nx-split">
        <div className="nx-stack">
          <Panel className="nx-filter-fields">
            <FormField label="Harness">
              <Select
                value={filter.harness}
                onChange={(e) =>
                  update({ harness: e.currentTarget.value as AgentRailFilter["harness"] })
                }
              >
                <option value="all">All harnesses</option>
                {harnesses.map((kind) => (
                  <option key={kind} value={kind}>
                    {harnessLabel(kind)}
                  </option>
                ))}
              </Select>
            </FormField>
            <FormField label="Presence">
              <Select
                value={filter.presence}
                onChange={(e) =>
                  update({ presence: e.currentTarget.value as AgentRailFilter["presence"] })
                }
              >
                {PRESENCE.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </FormField>
            <FormField label="Sort">
              <Select
                value={filter.sort === "za" ? "az" : filter.sort}
                onChange={(e) =>
                  update({ sort: e.currentTarget.value as AgentRailFilter["sort"] })
                }
              >
                <option value="recent">Recent activity</option>
                <option value="az">Name</option>
              </Select>
            </FormField>
          </Panel>
          {showRemote && (
            <Panel
              key={authority ?? "unproved"}
              title="Remote agents"
              data-testid="nexus-filters-remote"
            >
              <ListRow
                onClick={() => updateRemote((prev) => setRemoteHideAll(prev, !view.hideAll))}
                title={view.hideAll ? "Show remote agents" : "Hide remote agents"}
                subtitle="Agents on linked machines"
              />
              {view.hiddenNodes.map((node) => (
                <ListRow
                  key={`node:${node}`}
                  onClick={() =>
                    writeRemote((prev, bucket) => setRemoteNodeHidden(prev, bucket, node, false))
                  }
                  title={`Show ${node}`}
                  subtitle="Hidden machine"
                />
              ))}
              {view.hiddenAgents.map((agent) => (
                <ListRow
                  key={`agent:${agent.key}`}
                  onClick={() =>
                    writeRemote((prev, bucket) => showRemoteAgent(prev, bucket, agent.key))
                  }
                  title={`Show ${agent.label}`}
                  subtitle="Hidden agent"
                />
              ))}
            </Panel>
          )}
        </div>
        <Panel title="Matching agents" data-testid="nexus-filters-matching">
          {matching.map((m) => {
            const status = agentStatus(m.presence, offline);
            const mark =
              unread && gateway && m.agentId
                ? unread.mark(gateway, {
                    kind: "agent",
                    agentId: m.agentId,
                    sessionId: m.sessionId,
                  })
                : null;
            return (
              <div className="nx-filter-row" key={JSON.stringify(memberBinding(m))}>
                <ListRow
                  onClick={() => ui.openAgentSession(m.name, memberBinding(m))}
                  leading={<Avatar m={m} snapshot={snapshot} />}
                  title={m.name}
                  subtitle={
                    <>
                      {status.label}
                      <HarnessMark harness={m.agent} />
                    </>
                  }
                  trailing={
                    mark?.kind === "count" ? (
                      <StatusPill tone="strong">{mark.count}</StatusPill>
                    ) : undefined
                  }
                />
                {!mark && (
                  <AgentActionsMenu
                    ui={ui}
                    member={m}
                    runtime={findExactRuntimeForMember(snapshot.runtimes, m)}
                    offline={offline}
                    compact
                  />
                )}
              </div>
            );
          })}
          {!matching.length && (
            <StatePanel
              tone={snapshot.loading ? "loading" : "empty"}
              title={snapshot.loading ? "Loading agents…" : "No agents match this filter"}
            />
          )}
        </Panel>
      </div>
    </DetailPage>
  );
}

/** #channel actions (channel-menu): open, members, rename, archive. */
export function ChannelActionsSheet({
  thread,
  ui,
  name,
  onClose,
}: {
  ui: NexusUi;
  name: string;
  thread?: ReturnType<NexusUi["captureThread"]>;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<"rename" | "archive" | null>(null);
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rename = async () => {
    const next = value.trim().replace(/^#+\s*/, "");
    if (!next || next === name) return setMode(null);
    setBusy(true);
    setError(null);
    try {
      if (await ui.renameThread(thread, next)) onClose();
    } catch (cause) {
      const formatted = formatNewChannelError(cause, next);
      setError(formatted.fieldError ?? formatted.formError ?? "Could not rename channel.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <ActionSheet
      title={`#${name}`}
      subtitle="Channel actions"
      onClose={onClose}
      testId="nexus-channel-actions"
    >
      <ListRow
        chevron
        leading={<Hash size={17} aria-hidden="true" />}
        title="Open channel"
        onClick={() => {
          onClose();
          ui.openConversation("thread", name);
        }}
      />
      <ListRow
        chevron
        leading={<Users size={17} aria-hidden="true" />}
        title="View members"
        onClick={() => {
          onClose();
          ui.openThreadBrief(name);
        }}
      />
      {thread && (
        <ListRow
          chevron
          leading={<Pencil size={17} aria-hidden="true" />}
          title="Rename channel"
          aria-expanded={mode === "rename"}
          onClick={() => setMode(mode === "rename" ? null : "rename")}
        />
      )}
      <ListRow
        chevron
        leading={<Archive size={17} aria-hidden="true" />}
        title="Archive channel"
        aria-expanded={mode === "archive"}
        onClick={() => setMode(mode === "archive" ? null : "archive")}
      />
      {thread && mode === "rename" && (
        <form
          className="nx-sheet-inline"
          onSubmit={(event) => {
            event.preventDefault();
            void rename();
          }}
        >
          <Input
            aria-label="New name"
            autoFocus
            value={value}
            disabled={busy}
            onChange={(e) => setValue(e.currentTarget.value)}
          />
          {error && <p role="alert">{error}</p>}
          <div className="nx-page-actions">
            <Button variant="primary" type="submit" disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      )}
      {mode === "archive" && (
        <div className="nx-sheet-inline">
          <p>
            Archive #{name}? It leaves the rail; you can find it in Archived threads.
          </p>
          <div className="nx-page-actions">
            <Button variant="outline" onClick={() => setMode(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                onClose();
                void ui.archiveThread(name);
              }}
            >
              Archive
            </Button>
          </div>
        </div>
      )}
    </ActionSheet>
  );
}

/** Linked machine actions (remote-menu): view, message, manage, disconnect. */
export function MachineActionsSheet({
  ui,
  node,
  label,
  members,
  onClose,
}: {
  ui: NexusUi;
  node: string;
  label: string;
  members: readonly NexusMember[];
  onClose: () => void;
}) {
  const [mode, setMode] = useState<"message" | "disconnect" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gateway = ui.store.getSnapshot().status?.gatewayUrl ?? null;
  const open = (params: Record<string, string>) => {
    onClose();
    ui.ctx.nav.openSurface("nexus", params, { title: "Nexus" });
  };
  const disconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      await createPeerLinksApi(ui.ctx.backend, gateway).removeLink(node);
      onClose();
      void ui.store.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not disconnect.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <ActionSheet
      title={label}
      subtitle="Linked machine actions"
      onClose={onClose}
      testId="nexus-machine-actions"
    >
      <ListRow
        chevron
        leading={<Monitor size={17} aria-hidden="true" />}
        title="View machine"
        onClick={() => open({ view: "links", node })}
      />
      <ListRow
        chevron
        leading={<MessageCircle size={17} aria-hidden="true" />}
        title="Message an agent"
        disabled={!members.length}
        aria-expanded={mode === "message"}
        onClick={() => {
          if (members.length === 1) {
            onClose();
            ui.openAgentSession(members[0]!.name, memberBinding(members[0]!));
          } else setMode(mode === "message" ? null : "message");
        }}
      />
      <ListRow
        chevron
        leading={<Link2 size={17} aria-hidden="true" />}
        title="Manage link"
        onClick={() => open({ view: "links" })}
      />
      <ListRow
        chevron
        leading={<Unlink size={17} aria-hidden="true" />}
        title="Disconnect"
        aria-expanded={mode === "disconnect"}
        onClick={() => setMode(mode === "disconnect" ? null : "disconnect")}
      />
      {mode === "message" && (
        <div className="nx-sheet-inline">
          {members.map((m) => (
            <ListRow
              key={JSON.stringify(memberBinding(m))}
              title={m.remoteName || m.name}
              subtitle={agentStatus(m.presence).label}
              onClick={() => {
                onClose();
                ui.openAgentSession(m.name, memberBinding(m));
              }}
            />
          ))}
        </div>
      )}
      {mode === "disconnect" && (
        <div className="nx-sheet-inline">
          <p>
            Disconnect {label}? Its agents leave this rail until the machines link again.
          </p>
          {error && <p role="alert">{error}</p>}
          <div className="nx-page-actions">
            <Button variant="outline" disabled={busy} onClick={() => setMode(null)}>
              Cancel
            </Button>
            <Button variant="destructive" disabled={busy} onClick={() => void disconnect()}>
              {busy ? "Disconnecting…" : "Disconnect"}
            </Button>
          </div>
        </div>
      )}
    </ActionSheet>
  );
}
