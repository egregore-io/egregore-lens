import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Puzzle, Repeat, SlidersHorizontal } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays";
import { Identicon } from "@/ui/design/primitives/display";
import { DialogFrame } from "@/ui/design/patterns/frames";
import type { JobRoleDefinition } from "@/ui/extensions/host";
import type { PresentationMark, ProjectFleetAvatar } from "@/ports";
import {
  jobInfo,
  planRoleSwitch,
  roleSetup,
  skillsLoadedFor,
  switchAgentRole,
  type ProjectRolesState,
  type RoleAgentDriver,
  type RoleJob,
  type RoleSwitchLocalCommit,
} from "@/ui/extensions/host";
import { RoleSwatch, SectionHead } from "./RoleParts";
import { LooseBundlePanel } from "./LooseBundlePanel";
import { relativeTime } from "./rolesFormat";

export type RolesAgent = Readonly<{
  agentId: string;
  name: string;
  /** The Gateway of the agent's project link; null on a legacy link. */
  gatewayUrl: string | null;
  /** Effective per-project role id (or legacy fleet fallback when absent). */
  jobRole: string | null;
  /** True when an explicit `(projectId, agentId)` membership entry exists. */
  memberPresent?: boolean;
  activity: "working" | "waiting" | "idle" | null;
  online: boolean;
  /** The harness as the fleet words it ("Claude Code", "Codex"), and its mark. */
  harness?: string | null;
  harnessMark?: PresentationMark;
  /** The agent's live session, when it reports one. */
  sessionId?: string | null;
  /** The provider's avatar; an identicon of the name when absent. */
  avatar?: ProjectFleetAvatar;
}>;

export type SwitchAsk = Readonly<{
  agent: RolesAgent;
  from: JobRoleDefinition | null;
  to: JobRoleDefinition | null;
  /** The role button the switch was picked from; focus returns to it when the dialog closes. */
  returnTo: HTMLElement | null;
}>;

export function RoleMenu({
  agent,
  current,
  roles,
  state,
  onPick,
  trigger,
  triggerClassName = "lens-roles-pick",
}: {
  agent: RolesAgent;
  current: JobRoleDefinition | null;
  roles: readonly JobRoleDefinition[];
  state: ProjectRolesState;
  onPick: (to: JobRoleDefinition | null, returnTo: HTMLElement | null) => void;
  /** The trigger's content; the role chip when omitted. */
  trigger?: ReactNode;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    const active =
      list?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]:not(:disabled)') ??
      list?.querySelector<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)');
    active?.focus({ preventScroll: true });
  }, [open]);
  const pick = (to: JobRoleDefinition | null) => {
    setOpen(false);
    if ((to?.id ?? null) !== (current?.id ?? null)) onPick(to, triggerRef.current);
  };
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)'),
    );
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(idx + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button ref={triggerRef} type="button" className={triggerClassName} data-none={current ? undefined : "true"} aria-label={`Role for ${agent.name}: ${current?.label ?? "No role"}`}>
          {trigger ?? <>
            <RoleSwatch role={current} />
            <span>{current?.label ?? "No role"}</span>
            <ChevronDown size={11} aria-hidden="true" />
          </>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="lens-roles-pop" aria-label={`Role for ${agent.name}`}>
        <div className="lens-roles-pop-title">Role for {agent.name}</div>
        <div ref={listRef} className="lens-roles-pop-list" role="menu" onKeyDown={onMenuKeyDown}>
          <button type="button" role="menuitemradio" aria-checked={!current} className="lens-roles-pop-row" onClick={() => pick(null)}>
            <RoleSwatch kind="none" />
            <span>No role</span>
            <em>base skill only</em>
          </button>
          {roles.map((role) => (
            <button
              key={role.id}
              type="button"
              role="menuitemradio"
              aria-checked={current?.id === role.id}
              className="lens-roles-pop-row"
              onClick={() => pick(role)}
            >
              <RoleSwatch role={role} />
              <span>{role.label}</span>
              <em>{roleSetup(state, role.id).skills.length + 1} skills</em>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function SwitchDialog({
  ask,
  projectId,
  state,
  ownJobs,
  catalogue,
  driver,
  by,
  onCommitLocal,
  onClose,
}: {
  ask: SwitchAsk;
  projectId: string;
  state: ProjectRolesState;
  ownJobs: readonly string[];
  catalogue: readonly RoleJob[];
  driver: RoleAgentDriver | null;
  by: string;
  onCommitLocal?: (commit: RoleSwitchLocalCommit) => Promise<void> | void;
  onClose: (done: string | null) => void;
}) {
  const { agent, from, to } = ask;
  const blocked = !driver
    ? "The Nexus plugin is not running, so no role can be changed now."
    : !agent.gatewayUrl
      ? `${agent.name}'s project link names no Gateway, so its role cannot be changed here.`
      : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const plan = planRoleSwitch({ state, fromRoleId: from?.id ?? null, toRoleId: to?.id ?? null, toLabel: to?.label ?? null, ownJobs });
  const anyJobs = plan.detach.length + plan.attach.length + plan.keepJobs.length + plan.ownJobs.length > 0;
  const runOf = (name: string) => {
    const owner = to && roleSetup(state, to.id).jobs.find((j) => j.name === name)
      ? roleSetup(state, to.id).jobs.find((j) => j.name === name)
      : from ? roleSetup(state, from.id).jobs.find((j) => j.name === name) : undefined;
    return owner?.run === "one" ? " · one agent of the role" : "";
  };
  const when = (name: string) => jobInfo(catalogue, name).when;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const cancel = () => {
    if (!busyRef.current) onCloseRef.current(null);
  };

  async function confirm() {
    if (!driver || !agent.gatewayUrl) return;
    setBusy(true);
    setError(null);
    try {
      const result = await switchAgentRole({
        projectId,
        // Captured once here and used for the write, the note and any undo.
        agent: { agentId: agent.agentId, name: agent.name, gatewayUrl: agent.gatewayUrl },
        fromRaw: agent.jobRole,
        ...(agent.memberPresent !== undefined ? { fromMemberPresent: agent.memberPresent } : {}),
        from: from ? { id: from.id, label: from.label } : null,
        to: to ? { id: to.id, label: to.label } : null,
        by,
        ownJobs,
        state,
        ...(onCommitLocal ? { onCommitLocal } : {}),
        driver,
      });
      const done = to ? `${agent.name} is now ${to.label}.` : `${agent.name} has no role.`;
      onClose(result.warning ? `${done} ${result.warning}` : done);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const title = `${agent.name}: ${from?.label ?? "No role"} → ${to?.label ?? "No role"}`;
  if (typeof document === "undefined") return null;
  // Portalled to the body so the Agents page (and any glass plate around it)
  // never clips or positions the dialog; the backdrop dims the page behind it.
  return createPortal(
    <DialogFrame
      title={title}
      note={<>Nothing {agent.name} can do changes. Only what is loaded for it.</>}
      onClose={cancel}
      closeLabel="Cancel role switch"
      closeDisabled={busy}
      closeOnOverlayMouseDown={!busy}
      returnFocusTo={ask.returnTo}
      overlayClassName="lens-roles-dialog-backdrop"
      panelClassName="lens-roles-dialog"
      panelProps={{
        "data-testid": "roles-switch-dialog",
      }}
      footer={
        <>
          <Button variant="quiet" onClick={cancel} disabled={busy}>Cancel</Button>
          <Button
            variant="primary"
            onClick={() => void confirm()}
            disabled={busy || blocked !== null}
            title={blocked ?? undefined}
          >
            {busy ? "Switching…" : "Switch role"}
          </Button>
        </>
      }
    >
      <div className="lens-roles-sw-head"><Puzzle size={11} aria-hidden="true" /> Skills</div>
      <ul className="lens-roles-sw-list" aria-label="Skills">
        {plan.unload.map((s) => <li key={`u-${s}`} data-kind="del"><b>−</b><span className="lens-roles-mono">{s}</span></li>)}
        {plan.load.map((s) => <li key={`l-${s}`} data-kind="add"><b>+</b><span className="lens-roles-mono">{s}</span></li>)}
        {plan.keep.map((s) => <li key={`k-${s}`}><b>=</b><span className="lens-roles-mono">{s}</span></li>)}
      </ul>
      <div className="lens-roles-sw-head"><Repeat size={11} aria-hidden="true" /> Jobs</div>
      {anyJobs ? (
        <ul className="lens-roles-sw-list" aria-label="Jobs">
          {plan.detach.map((j) => <li key={`d-${j.name}`} data-kind="del"><b>−</b><span className="lens-roles-mono">{j.name}</span><i>{when(j.name)}{runOf(j.name)}</i></li>)}
          {plan.attach.map((j) => <li key={`a-${j.name}`} data-kind="add"><b>+</b><span className="lens-roles-mono">{j.name}</span><i>{when(j.name)}{runOf(j.name)}</i></li>)}
          {plan.keepJobs.map((j) => <li key={`k-${j.name}`}><b>=</b><span className="lens-roles-mono">{j.name}</span><i>{when(j.name)}{runOf(j.name)}</i></li>)}
          {plan.ownJobs.map((name) => <li key={`o-${name}`}><b>=</b><span className="lens-roles-mono">{name}</span><i>own job, stays</i></li>)}
        </ul>
      ) : (
        <p className="lens-roles-dialog-p">Neither role brings jobs.</p>
      )}
      <div className="lens-roles-sw-note">
        <span>{agent.name} is sent</span>
        <code data-testid="roles-switch-note">{plan.note}</code>
      </div>
      <p className="lens-roles-dialog-p">
        {agent.activity === "working"
          ? `${agent.name} is working. The note arrives after its current turn.`
          : agent.online
            ? `${agent.name} is idle. The note arrives now.`
            : `${agent.name} is offline. The note waits until it is back.`}
      </p>
      <p className="lens-roles-dialog-p">
        Standing instructions and loose MCP/tool defaults from the new role load on {agent.name}&apos;s next boot (launch, resume, or restart).
      </p>
      {blocked ? <p className="lens-roles-error">{blocked}</p> : null}
      {error ? <p className="lens-roles-error" role="alert">{error}</p> : null}
    </DialogFrame>,
    document.body,
  );
}

export function AgentsPane({
  projectId,
  projectName,
  agents,
  roles,
  roleOf,
  state,
  ownJobsOf,
  catalogue,
  driver,
  by,
  onStatus,
}: {
  projectId: string;
  projectName: string;
  agents: readonly RolesAgent[];
  roles: readonly JobRoleDefinition[];
  roleOf: (agent: RolesAgent) => JobRoleDefinition | null;
  state: ProjectRolesState;
  ownJobsOf: (agent: RolesAgent) => readonly string[];
  catalogue: readonly RoleJob[];
  driver: RoleAgentDriver | null;
  by: string;
  onStatus: (message: string) => void;
}) {
  const [ask, setAsk] = useState<SwitchAsk | null>(null);
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
  const canOverride = Boolean(driver?.readAgentConfig && driver?.setAgentConfigScope);
  return (
    <>
      <div className="lens-roles-head">
        <RoleSwatch kind="none" large />
        <div className="lens-roles-head-mid">
          <h1 className="lens-roles-title">Agents</h1>
          <p className="lens-roles-sub">
            Who has which role in {projectName}. Changing a role swaps the preloaded skills and sends the agent one short note.
          </p>
        </div>
      </div>
      {agents.length === 0 ? (
        <p className="lens-roles-empty">No agent is linked to {projectName} yet.</p>
      ) : (
        <ul className="lens-roles-rows" aria-label="Agents">
          {agents.map((agent) => {
            const role = roleOf(agent);
            const roleJobs = role ? roleSetup(state, role.id).jobs : [];
            const own = ownJobsOf(agent).filter((name) => !roleJobs.some((job) => job.name === name));
            return (
              <li key={agent.agentId} className="lens-roles-row" data-testid={`roles-agent-${agent.agentId}`}>
                <Identicon seed={agent.name} className="lens-roles-avatar" />
                <div className="lens-roles-row-mid">
                  <span className="lens-roles-row-title">{agent.name}</span>
                  <span className="lens-roles-row-sub lens-roles-mono" aria-label={`${agent.name} loads`}>
                    {skillsLoadedFor(state, role?.id ?? null).join(" · ")}
                  </span>
                  {roleJobs.length + own.length > 0 ? (
                    <span className="lens-roles-agent-jobs" aria-label={`${agent.name} jobs`}>
                      <Repeat size={10} aria-hidden="true" />
                      {roleJobs.map((job) => (
                        <span key={job.name} className="lens-roles-mono" title={`From the ${role?.label} role`}>
                          {job.name}{job.run === "one" ? " · shared" : ""}
                        </span>
                      ))}
                      {own.map((name) => (
                        <span key={name} className="lens-roles-mono" data-own="true" title={`${agent.name}'s own job · stays on any role`}>
                          {name} · own
                        </span>
                      ))}
                    </span>
                  ) : null}
                </div>
                {canOverride ? (
                  <Button
                    size="xs"
                    variant="quiet"
                    aria-expanded={expandedAgentId === agent.agentId}
                    aria-label={`Overrides for ${agent.name}`}
                    onClick={() =>
                      setExpandedAgentId((cur) => (cur === agent.agentId ? null : agent.agentId))
                    }
                  >
                    <SlidersHorizontal size={12} aria-hidden="true" /> Overrides
                  </Button>
                ) : null}
                <RoleMenu
                  agent={agent}
                  current={role}
                  roles={roles}
                  state={state}
                  onPick={(to, returnTo) => setAsk({ agent, from: role, to, returnTo })}
                />
                {canOverride && expandedAgentId === agent.agentId ? (
                  <div className="lens-roles-agent-overrides" data-testid={`roles-agent-overrides-${agent.agentId}`}>
                    <LooseBundlePanel
                      scope={`agent:${agent.agentId}`}
                      title={`Overrides for ${agent.name}`}
                      subtitle="Add, allow, or deny MCP tools or add standing instructions for this agent without leaving its role. Loads on next boot."
                      projectId={projectId}
                      roleId={role?.id ?? null}
                      agentId={agent.agentId}
                      driver={driver}
                      allowAddendum
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <SectionHead title="Recent role changes" />
      {state.changes.length === 0 ? (
        <p className="lens-roles-empty">No role has changed in {projectName} yet.</p>
      ) : (
        <ul className="lens-roles-rows" aria-label="Recent role changes">
          {state.changes.map((change) => (
            <li key={change.id} className="lens-roles-row">
              <Identicon seed={change.agentName} className="lens-roles-avatar" />
              <div className="lens-roles-row-mid">
                <span className="lens-roles-row-title">{change.agentName}: {change.fromLabel} → {change.toLabel}</span>
                <span className="lens-roles-row-sub">
                  {relativeTime(change.at)} · by {change.by} · {change.noteStatus === "unknown" ? "note not confirmed" : "note sent"}: “{change.note}”
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {ask ? (
        <SwitchDialog
          ask={ask}
          projectId={projectId}
          state={state}
          ownJobs={ownJobsOf(ask.agent)}
          catalogue={catalogue}
          driver={driver}
          by={by}
          onClose={(done) => {
            setAsk(null);
            if (done) onStatus(done);
          }}
        />
      ) : null}
    </>
  );
}
