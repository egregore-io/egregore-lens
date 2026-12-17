// v5 detail pages (T-1522 batch "Session and agent detail pages"): More,
// Agent actions, Session controls and the focused Restart dialog. Each page
// is bound to the exact agent/session ids it was opened with and calls the
// same handlers the rail's agent menu uses.
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  Cpu,
  Gauge,
  History,
  Inbox,
  MessageCircle,
  MessagesSquare,
  Monitor,
  PanelsTopLeft,
  RotateCcw,
  RotateCw,
  Settings,
  SlidersHorizontal,
  Square,
  User,
  Users,
} from "lucide-react";
import { Button, Select } from "@/ui/design/primitives/controls";
import { FormField } from "@/ui/design/patterns/forms";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import type { NexusSnapshot } from "../store";
import {
  isRemoteMember,
  remoteNodeOf,
  type NexusMember,
  type NexusRuntime,
} from "../model";
import {
  agentLifecycleTargetKey,
  resolveAgentLifecycleAvailability,
} from "../agentLifecycle";
import { classifyRuntimeTransport } from "../sessionRuntimeMode";
import { useRemoteRailPrefs } from "../railPrefs";
import { hideRemoteAgent } from "../railRemoteGroups";
import { findExactRuntimeForMember } from "./CompactingStrip";
import { AgentLifecycleDialog, useAgentMenuActions } from "./AgentContextMenu";
import { memberBinding } from "./AgentActionsMenu";
import { GatewayOfflineMark } from "./StatusBanner";
import { bytesLabel, readingFor, useAdminMemory } from "./AdminMemory";
import {
  Avatar,
  memberFromParams,
  memberProject,
  openAgentPage,
  openProfile,
} from "./NexusDirectory";
import {
  ActionSheet,
  DetailPage,
  InlineConfirm,
  ListRow,
  PageHeader,
  Panel,
  StatePanel,
  StatusPill,
  agentStatus,
} from "./kit";
import "./detailPages.css";

const NO_SUB = () => () => {};

function openView(ui: NexusUi, params: Record<string, string>) {
  if (params.view === "settings" && !params.model && ui.ctx.nav.openSettings?.("settings", params.section)) return;
  ui.ctx.nav.openSurface("nexus", params, { title: "Nexus" });
}

// ── More (phone) ────────────────────────────────────────────────────────

const MORE_ROWS: readonly {
  title: string;
  subtitle?: string;
  Icon: typeof Users;
  params: Record<string, string>;
}[] = [
  { title: "Agents", subtitle: "Browse identities", Icon: Users, params: { view: "agents" } },
  { title: "Inbox", subtitle: "Mentions and questions", Icon: Inbox, params: { view: "dashboard" } },
  {
    title: "Messages",
    subtitle: "Conversations and channels",
    Icon: MessagesSquare,
    params: { view: "sessions" },
  },
  { title: "Jobs", subtitle: "Recurring work", Icon: CalendarClock, params: { view: "jobs" } },
  {
    title: "Manager",
    subtitle: "Accounts and allowance",
    Icon: Gauge,
    params: { view: "manager" },
  },
  { title: "Settings", Icon: Settings, params: { view: "settings" } },
];

export function MoreView({ ui }: { ui: NexusUi }) {
  const [editing, setEditing] = useState(false);
  return (
    <DetailPage width="narrow" data-testid="nexus-more">
      <PageHeader
        title="More"
        actions={
          <Button variant="outline" onClick={() => setEditing(true)}>
            <SlidersHorizontal size={15} aria-hidden="true" />
            Edit shortcuts
          </Button>
        }
      />
      <Panel title="Nexus">
        {MORE_ROWS.map(({ title, subtitle, Icon, params }) => (
          <ListRow
            key={title}
            chevron
            leading={<Icon size={18} aria-hidden="true" />}
            title={title}
            subtitle={subtitle}
            onClick={() => openView(ui, params)}
          />
        ))}
      </Panel>
      {editing ? (
        <ActionSheet
          title="Edit shortcuts"
          subtitle="Choose the shortcuts you want in the dock."
          onClose={() => setEditing(false)}
        >
          <StatePanel
            tone="unavailable"
            title="Dock shortcuts are not available yet"
            body="Lens does not let plugins add dock shortcuts yet."
          />
        </ActionSheet>
      ) : null}
    </DetailPage>
  );
}

// ── Shared agent page frame ─────────────────────────────────────────────

/** Resolve the page's bound member; a missing one shows the profile's
 * "no longer available" state. */
function AgentPageFrame({
  ui,
  params,
  testId,
  children,
}: {
  ui: NexusUi;
  params: Record<string, unknown>;
  testId: string;
  children: (member: NexusMember, snapshot: NexusSnapshot) => ReactNode;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const member = memberFromParams(snapshot, params);
  return (
    <DetailPage data-testid={testId}>
      {snapshot.gatewayOffline && (
        <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
      )}
      {member ? (
        children(member, snapshot)
      ) : (
        <StatePanel
          tone={snapshot.loading ? "loading" : "empty"}
          title={snapshot.loading ? "Loading agent…" : "Agent unavailable"}
          body={
            snapshot.loading
              ? undefined
              : "This session is no longer available. Select the agent again."
          }
          actions={
            <Button variant="outline" onClick={() => openView(ui, { view: "agents" })}>
              All agents
              <ChevronRight size={15} aria-hidden="true" />
            </Button>
          }
        />
      )}
    </DetailPage>
  );
}

/** Lifecycle availability for one member on its exact binding, the same
 * rules the agent menu applies. */
export function useMemberLifecycle(ui: NexusUi, member: NexusMember) {
  const snapshot = useNexusSnapshot(ui.store);
  const offline = Boolean(snapshot.gatewayOffline);
  const ops = useSyncExternalStore(
    ui.agentLifecycle?.subscribe ?? NO_SUB,
    () => ui.agentLifecycle?.getSnapshot() ?? null,
    () => null,
  );
  const runtime: NexusRuntime | null = findExactRuntimeForMember(
    snapshot.runtimes,
    member,
  );
  const binding = memberBinding(member);
  const gatewayUrl = snapshot.status?.gatewayUrl ?? "";
  const operation =
    ops?.get(
      agentLifecycleTargetKey(gatewayUrl, binding.agentId, binding.sessionId, binding.node),
    ) ?? null;
  const avail = resolveAgentLifecycleAvailability({
    status: snapshot.status,
    offline,
    member,
    runtime,
    operation,
    remoteAllowed: !isRemoteMember(member) || Boolean(ui.isOwnerRemoteNode?.(remoteNodeOf(member))),
  });
  const lifecycle =
    avail.authorized && Boolean(avail.target) && typeof ui.runAgentLifecycleAction === "function";
  return {
    offline,
    runtime,
    canRestart: lifecycle && avail.canRestart,
    canStop: lifecycle && avail.canStop,
    run: (action: "restart" | "stop" | "resume") =>
      ui.runAgentLifecycleAction(member, action),
  };
}

function subtitleFor(m: NexusMember) {
  return [m.name, memberProject(m)].filter(Boolean).join(" · ");
}

// ── Agent actions ───────────────────────────────────────────────────────

export function AgentActionsView({
  ui,
  params,
}: {
  ui: NexusUi;
  params: Record<string, unknown>;
}) {
  return (
    <AgentPageFrame ui={ui} params={params} testId="nexus-agent-actions">
      {(m) => <AgentActions ui={ui} member={m} />}
    </AgentPageFrame>
  );
}

function AgentActions({ ui, member: m }: { ui: NexusUi; member: NexusMember }) {
  const life = useMemberLifecycle(ui, m);
  const menu = useAgentMenuActions(ui, life.offline);
  const [, updateRemote] = useRemoteRailPrefs(ui.ctx.storage);
  const [confirm, setConfirm] = useState<"restart" | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const binding = memberBinding(m);
  const remote = isRemoteMember(m);
  const canRename = !life.offline && !remote && typeof ui.renameAgent === "function";
  const renaming = menu.agentRenaming;
  const { startRename } = menu;
  useEffect(() => {
    if (canRename && !renaming) startRename(m);
  }, [canRename, renaming, startRename, m]);
  const gateway = ui.store.getSnapshot().status?.gatewayUrl ?? null;
  const killing = menu.agentLifecycle?.action === "kill" ? menu.agentLifecycle : null;

  async function restart() {
    setRestarting(true);
    setError(null);
    try {
      await life.run("restart");
      setConfirm(null);
    } catch (err) {
      setError(humanErrorMessage(err, "Could not restart agent."));
    } finally {
      setRestarting(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Agent actions"
        subtitle={subtitleFor(m)}
        actions={
          <Button variant="outline" onClick={() => openProfile(ui, m)}>
            <ArrowLeft size={15} aria-hidden="true" />
            Back to profile
          </Button>
        }
      />
      <div className="nx-grid2">
        <Panel title={m.name}>
          <ListRow
            chevron
            leading={<MessageCircle size={18} aria-hidden="true" />}
            title="Open conversation"
            subtitle="Continue in place"
            onClick={() => ui.openAgentSession(m.name, binding)}
          />
          <ListRow
            chevron
            leading={<PanelsTopLeft size={18} aria-hidden="true" />}
            title="Float"
            subtitle="Separate window"
            disabled={life.offline}
            onClick={() => ui.openAgentSessionInRail(m.name, binding, "float")}
          />
          <ListRow
            chevron
            leading={<User size={18} aria-hidden="true" />}
            title="Details"
            subtitle="Identity and session"
            onClick={() => ui.openAgentBrief(m.name, binding)}
          />
          {!remote ? (
            <ListRow
              chevron
              leading={<Cpu size={18} aria-hidden="true" />}
              title="Memory & restarts"
              subtitle="Rules for this agent"
              onClick={() => openAgentPage(ui, "agent-memory", m)}
            />
          ) : null}
        </Panel>
        <div className="nx-stack">
          <Panel title="Rename agent" className="nx-form-panel">
            <FormField label="Display name">
              <input
                className="lens-input"
                value={renaming?.value ?? m.name}
                disabled={!canRename || renaming?.busy}
                onChange={(e) => menu.updateRenameValue(m, e.currentTarget.value)}
                onKeyDown={menu.handleRenameKeyDown}
              />
            </FormField>
            {renaming?.error ? (
              <p className="nx-form-error" role="alert">
                {renaming.error}
              </p>
            ) : null}
            <div className="nx-page-actions">
              <Button
                variant="outline"
                disabled={!canRename || !renaming || renaming.busy}
                onClick={() => void menu.commitRename()}
              >
                {renaming?.busy ? "Saving…" : "Save name"}
              </Button>
            </div>
          </Panel>
          <Panel title="Session controls">
            <div className="nx-page-actions">
              <Button
                variant="outline"
                disabled={!life.canRestart || restarting}
                onClick={() => setConfirm("restart")}
              >
                <RotateCw size={15} aria-hidden="true" />
                Restart
              </Button>
              <Button
                variant="outline"
                disabled={!remote || !gateway}
                title={remote ? undefined : "Only agents from linked machines can be hidden"}
                onClick={() =>
                  updateRemote((prev) => hideRemoteAgent(prev, gateway, m))
                }
              >
                Hide from rail
              </Button>
              <Button
                variant="outline"
                disabled={life.offline || remote || typeof ui.killAgent !== "function"}
                onClick={() => menu.startKill(m)}
              >
                Kill runtime
              </Button>
            </div>
            {confirm === "restart" ? (
              <InlineConfirm
                question={`Interrupt the current turn and restart ${m.name}?`}
                confirmLabel="Restart now"
                busy={restarting}
                onCancel={() => setConfirm(null)}
                onConfirm={() => void restart()}
              />
            ) : null}
            {killing ? (
              <InlineConfirm
                question="Stop the running process? Work in progress may be lost."
                detail={killing.error ?? undefined}
                confirmLabel={killing.busy ? "Stopping…" : "Stop runtime"}
                busy={killing.busy}
                onCancel={menu.cancelLifecycle}
                onConfirm={() => void menu.commitLifecycle()}
              />
            ) : null}
            {error ? (
              <p className="nx-form-error" role="alert">
                {error}
              </p>
            ) : null}
          </Panel>
        </div>
      </div>
      <footer className="nx-related">
        <span>More</span>
        <button type="button" onClick={() => openAgentPage(ui, "session-controls", m)}>
          Session controls
          <ArrowUpRight size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          disabled={!life.canRestart}
          onClick={() => setRestartOpen(true)}
        >
          Restart {m.name}?
          <ArrowUpRight size={13} aria-hidden="true" />
        </button>
      </footer>
      {restartOpen ? (
        <RestartAgentDialog ui={ui} member={m} onClose={() => setRestartOpen(false)} />
      ) : null}
      {menu.agentLifecycle && menu.agentLifecycle.action !== "kill" ? (
        <AgentLifecycleDialog
          state={menu.agentLifecycle}
          onConfirm={menu.commitLifecycle}
          onCancel={menu.cancelLifecycle}
        />
      ) : null}
    </>
  );
}

// ── Session controls ────────────────────────────────────────────────────

export function SessionControlsView({
  ui,
  params,
}: {
  ui: NexusUi;
  params: Record<string, unknown>;
}) {
  return (
    <AgentPageFrame ui={ui} params={params} testId="nexus-session-controls">
      {(m) => <SessionControls ui={ui} member={m} />}
    </AgentPageFrame>
  );
}

function SessionControls({ ui, member: m }: { ui: NexusUi; member: NexusMember }) {
  const life = useMemberLifecycle(ui, m);
  const [open, setOpen] = useState<"interface" | "stop" | null>(null);
  const [busy, setBusy] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mode = classifyRuntimeTransport(life.runtime?.transport) ?? null;
  const canSwitch =
    !life.offline && Boolean(mode) && Boolean(m.agentId && m.sessionId) &&
    typeof ui.switchSessionMode === "function";

  async function act(work: () => Promise<unknown>, fallback: string) {
    setBusy(true);
    setError(null);
    try {
      await work();
      setOpen(null);
    } catch (err) {
      setError(humanErrorMessage(err, fallback));
    } finally {
      setBusy(false);
    }
  }

  function switchMode(next: "headed" | "headless") {
    if (!m.agentId || !m.sessionId || next === mode) return;
    const gatewayUrl = ui.store.getSnapshot().status?.connected
      ? (ui.store.getSnapshot().status?.gatewayUrl ?? undefined)
      : undefined;
    const node = remoteNodeOf(m);
    void act(
      () =>
        ui.switchSessionMode(m.name, next, {
          agentId: m.agentId!,
          sessionId: m.sessionId!,
          ...(gatewayUrl ? { gatewayUrl } : {}),
          ...(node ? { node } : {}),
        }),
      "Could not switch the interface.",
    );
  }

  return (
    <div className="nx-session-controls">
      <PageHeader
        before={
          <Button variant="outline" onClick={() => openAgentPage(ui, "agent-actions", m)}>
            <ArrowLeft size={15} aria-hidden="true" />
            Agent actions
          </Button>
        }
        title="Session controls"
        subtitle={`Manage ${m.name}’s running session without changing the permanent identity.`}
      />
      <Panel title="Current session">
        <ListRow
          chevron
          leading={<Monitor size={18} aria-hidden="true" />}
          title="Show interface"
          subtitle="Switch between headed and headless sessions"
          disabled={!canSwitch}
          onClick={() => setOpen(open === "interface" ? null : "interface")}
        />
        {open === "interface" ? (
          <div className="nx-inline-field">
            <FormField label="Interface">
              <Select
                value={mode ?? "headless"}
                disabled={busy}
                onChange={(e) =>
                  switchMode(e.currentTarget.value as "headed" | "headless")
                }
              >
                <option value="headless">Headless</option>
                <option value="headed">Headed</option>
              </Select>
            </FormField>
          </div>
        ) : null}
        <ListRow
          chevron
          leading={<RotateCcw size={18} aria-hidden="true" />}
          title="Restart"
          subtitle="Start a fresh process for this identity"
          disabled={!life.canRestart}
          onClick={() => setRestartOpen(true)}
        />
        <ListRow
          chevron
          leading={<Square size={18} aria-hidden="true" />}
          title="Stop"
          subtitle="End this session and keep its transcript"
          disabled={!life.canStop}
          onClick={() => setOpen(open === "stop" ? null : "stop")}
        />
        {open === "stop" ? (
          <InlineConfirm
            question="Stop this session?"
            detail="The current task will be interrupted. Saved messages remain available."
            confirmLabel={busy ? "Stopping…" : "Stop session"}
            busy={busy}
            onCancel={() => setOpen(null)}
            onConfirm={() => void act(() => life.run("stop"), "Could not stop the session.")}
          />
        ) : null}
        <ListRow
          chevron
          leading={<History size={18} aria-hidden="true" />}
          title="Resume a previous session"
          subtitle="Browse retained sessions"
          onClick={() => openView(ui, { view: "sessions" })}
        />
        {error ? (
          <p className="nx-form-error" role="alert">
            {error}
          </p>
        ) : null}
      </Panel>
      {restartOpen ? (
        <RestartAgentDialog ui={ui} member={m} onClose={() => setRestartOpen(false)} />
      ) : null}
    </div>
  );
}

// ── Restart dialog ──────────────────────────────────────────────────────

/** The focused "Restart Timber?" review: the agent row, its current task,
 * "Using X of Y" from the Gateway memory reading, and Confirm restart. */
export function RestartAgentDialog({
  ui,
  member: m,
  limitLabel,
  onClose,
}: {
  ui: NexusUi;
  member: NexusMember;
  /** The agent's effective stop limit, e.g. "6 GB". */
  limitLabel?: string | null;
  onClose: () => void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const life = useMemberLifecycle(ui, m);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = agentStatus(m.presence, life.offline);
  const running = status.label === "Working" ? { label: "Running", tone: "good" as const } : status;
  const reading = readingFor(useAdminMemory(ui, m.agentId ?? null, Boolean(m.agentId)), m.agentId);
  const used = bytesLabel(reading?.currentBytes);
  const limit = limitLabel ?? bytesLabel(reading?.limitBytes);
  const work = m.currentWork?.trim();

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await life.run("restart");
      onClose();
    } catch (err) {
      setError(humanErrorMessage(err, "Could not restart agent."));
      setBusy(false);
    }
  }

  if (typeof document === "undefined") return null;
  return createPortal(
    <ModalDialog
      ariaLabel={`Restart ${m.name}?`}
      onClose={onClose}
      closeOnOverlayMouseDown
      overlayClassName="nx-modal-overlay"
      panelClassName="nx-home nx-restart-dialog"
      closeButtonClassName="nx-restart-close"
    >
      <div className="nx-restart-body" data-testid="nexus-restart-dialog">
        <span className="nx-restart-icon" aria-hidden="true">
          <RotateCw size={22} />
        </span>
        <h1>Restart {m.name}?</h1>
        <p>This interrupts the running process. Review the current task before restarting.</p>
        <ListRow
          leading={<Avatar m={m} snapshot={snapshot} />}
          title={m.name}
          subtitle={[memberProject(m), work].filter(Boolean).join(" · ") || "No current task"}
          trailing={<StatusPill tone={running.tone}>{running.label}</StatusPill>}
        />
        <p className="nx-restart-usage">
          {used
            ? limit
              ? `Using ${used} of the ${limit} limit.`
              : `Using ${used}.`
            : limit
              ? `Memory in use is not available yet · ${limit} limit.`
              : "Memory in use is not available yet."}
        </p>
        {error ? (
          <p className="nx-form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="nx-page-actions nx-restart-actions">
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy || !life.canRestart}
            onClick={() => void confirm()}
          >
            {busy ? "Restarting…" : "Confirm restart"}
          </Button>
        </div>
      </div>
    </ModalDialog>,
    document.body,
  );
}
