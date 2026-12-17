// T-638: Details-only hover peek for rail agent lists (both Nexus rail and
// left-rail project agent lists). Shows identity, harness/model, state + last
// seen, current task, project, and subagents/usage at a glance — never the
// mention chat peek (no transcript, no composer, no session observer).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import {
  Activity as ActivityIcon,
  Check,
  ChevronDown,
  MessageCircle,
  MoreHorizontal,
  Send,
  UserRound,
} from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import type { LaneHookRequest } from "../hookRequestTypes";
import { classifyRuntimeTransport } from "../sessionRuntimeMode";
import { NexusWave } from "./NexusWave";
import { HarnessMark } from "./HarnessMark";
import { ListRow, StatusPill, type StatusPillTone } from "./kit";
import { humanAgentStatusLabel } from "@/lib/humanLabels";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HOVER_CARD_CLOSE_DELAY_MS,
  HOVER_CARD_OPEN_DELAY_MS,
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/ui/design/primitives/overlays";
import {
  JobRoleIcon,
  jobRoleColorVar,
} from "@/ui/design/patterns/badges/jobRoleVisuals";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import {
  exactSessionRuntimeForMember,
  harnessLabel,
  isLivePresence,
  isRemoteMember,
  isSignInRequiredPresence,
  isUnreachablePresence,
  SIGN_IN_REQUIRED_LABEL,
  isWaitingPresence,
  memberShortName,
  remoteNodeOf,
  type NexusMember,
  type NexusRuntime,
  type NexusSubagent,
} from "../model";
import { isOperatorStoppedRuntime } from "../agentLifecycle";
import { Identicon } from "../identicon";
import { NodeBadge } from "../shared";
import type { PluginContext } from "../plugin-api";
import type { NexusCompactionEpisode } from "../sessionStreamStore";
import { useRuntimeSnapshot } from "../useRuntimeSnapshot";
import { isRuntimeCompactionLive } from "./CompactingStrip";
import { formatRelativeSeen } from "../linksApi";

export interface AgentDetailsPeekProps {
  member: NexusMember;
  runtime?: NexusRuntime | null;
  avatarSeed?: string;
  gatewayUrl?: string | null;
  offline?: boolean;
  waitingOnYou?: boolean;
  waitingRequests?: number;
  compaction?: NexusCompactionEpisode | null;
  subagents?: readonly NexusSubagent[];
  isManager?: boolean;
  /** Optional plugin ctx for live runtime-snapshot telemetry ONLY while hovered. */
  ctx?: Pick<PluginContext, "events" | "backend" | "fail"> | null;
  sourceEpoch?: number;
  /** External close signal (for example when opening the row's context menu). */
  suppressOpen?: boolean;
  /** Optional interactive handler to assign or clear metadata.role. */
  onSetJobRole?: (jobRoleId: string | null) => Promise<void> | void;
  /** v5 peek actions on the exact agent: open the session, the actions
   * menu, the profile, a message. Absent actions render no button. */
  actions?: {
    session?: () => void;
    menu?: () => void;
    profile?: () => void;
    message?: () => void;
  };
  /** The pending-question store (all lanes); the peek shows this agent's. */
  questions?: {
    subscribe(listener: () => void): () => void;
    getPendingSnapshot(): readonly LaneHookRequest[];
  };
  children: ReactElement;
}

function formatLastSeen(timestamp: number | null | undefined, now = Date.now()): string | null {
  const words = formatRelativeSeen(timestamp, now, "words");
  if (!words) return null;
  return words === "Now" ? "just now" : words.charAt(0).toLowerCase() + words.slice(1);
}


function isExactRuntimeForMember(
  member: NexusMember,
  runtime: NexusRuntime | null | undefined,
): runtime is NexusRuntime {
  return exactSessionRuntimeForMember(member, runtime ? [runtime] : null) !== null;
}

function deriveState(input: {
  offline: boolean;
  waitingOnYou: boolean;
  waitingRequests: number;
  compaction: NexusCompactionEpisode | null;
  presence: string;
  stopped: boolean;
}): { tone: "waiting" | "compacting" | "busy" | "online" | "offline"; label: string } {
  if (input.offline) return { tone: "offline", label: "Gateway offline" };
  if (isUnreachablePresence(input.presence)) {
    return { tone: "waiting", label: "Unreachable" };
  }
  if (!input.stopped && isSignInRequiredPresence(input.presence)) {
    return { tone: "waiting", label: SIGN_IN_REQUIRED_LABEL };
  }
  if (input.waitingOnYou || isWaitingPresence(input.presence)) {
    return {
      tone: "waiting",
      label: input.waitingRequests > 1 ? `Waiting on you (${input.waitingRequests})` : "Waiting on you",
    };
  }
  if (input.compaction) return { tone: "compacting", label: "Compacting" };
  if (input.stopped || input.presence === "offline") return { tone: "offline", label: "Offline" };
  if (input.presence === "busy") return { tone: "busy", label: "Working" };
  if (isLivePresence(input.presence)) return { tone: "online", label: "Idle" };
  return { tone: "offline", label: humanAgentStatusLabel(input.presence, "Unknown") };
}

const NO_QUESTIONS_SUB = () => () => {};
const EMPTY_QUESTIONS: readonly LaneHookRequest[] = [];
const NO_QUESTIONS = () => EMPTY_QUESTIONS;

const PILL: Record<
  "waiting" | "compacting" | "busy" | "online" | "offline",
  StatusPillTone
> = {
  waiting: "warning",
  compacting: "warning",
  busy: "good",
  online: "default",
  offline: "default",
};

function AgentDetailsPeekBody({
  member,
  runtime = null,
  avatarSeed,
  gatewayUrl = null,
  offline = false,
  waitingOnYou = false,
  waitingRequests = 0,
  compaction = null,
  isManager = false,
  ctx = null,
  sourceEpoch,
  onSetJobRole,
  actions,
  questions,
  onRoleMenuOpenChange,
}: Omit<AgentDetailsPeekProps, "children" | "suppressOpen"> & {
  onRoleMenuOpenChange?: (open: boolean) => void;
}) {
  const jobRoles = useJobRoles();
  const resolvedJobRole = resolveJobRole(jobRoles, member.jobRole);
  const [roleMenuOpen, setRoleMenuOpen] = useState(false);
  const [savingRole, setSavingRole] = useState(false);
  const [roleSaveError, setRoleSaveError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const memberKey = `${member.agentId ?? ""}\0${member.sessionId ?? ""}\0${member.name}`;
  const activeMemberKeyRef = useRef(memberKey);
  activeMemberKeyRef.current = memberKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onRoleMenuOpenChange?.(false);
    };
  }, [onRoleMenuOpenChange]);

  const setRoleMenu = useCallback(
    (next: boolean) => {
      setRoleMenuOpen(next);
      onRoleMenuOpenChange?.(next);
    },
    [onRoleMenuOpenChange],
  );

  useEffect(() => {
    setRoleMenuOpen(false);
    setRoleSaveError(null);
    onRoleMenuOpenChange?.(false);
  }, [member.agentId, member.sessionId, offline, onRoleMenuOpenChange]);

  const handleSelectRole = async (nextRoleId: string | null) => {
    if (!onSetJobRole || savingRole) return;
    const targetMemberKey = activeMemberKeyRef.current;
    setSavingRole(true);
    setRoleSaveError(null);
    try {
      await onSetJobRole(nextRoleId);
      if (!mountedRef.current || activeMemberKeyRef.current !== targetMemberKey) return;
      setRoleMenu(false);
    } catch (error) {
      if (!mountedRef.current || activeMemberKeyRef.current !== targetMemberKey) return;
      setRoleSaveError(
        error instanceof Error && error.message.trim()
          ? error.message
          : "Could not update job role",
      );
    } finally {
      if (mountedRef.current && activeMemberKeyRef.current === targetMemberKey) {
        setSavingRole(false);
      }
    }
  };
  const exactRuntime = isExactRuntimeForMember(member, runtime) ? runtime : null;
  const remoteAgent = isRemoteMember(member);
  const binding =
    !offline &&
    !remoteAgent &&
    ctx &&
    gatewayUrl?.trim() &&
    member.agentId?.trim() &&
    member.sessionId?.trim()
      ? {
          gatewayUrl: gatewayUrl.trim(),
          agentId: member.agentId.trim(),
          runtimeId: member.sessionId.trim(),
        }
      : undefined;
  const runtimeSnapshot = useRuntimeSnapshot(
    ctx ?? ({} as Pick<PluginContext, "events" | "backend" | "fail">),
    ctx ? binding : undefined,
    sourceEpoch,
  );
  const liveSnapshotReady = Boolean(
    !offline &&
      runtimeSnapshot &&
      runtimeSnapshot.phase === "ready" &&
      !runtimeSnapshot.closed &&
      !runtimeSnapshot.awaitingRecovery,
  );
  const snapshotDegraded = Boolean(
    !offline &&
      runtimeSnapshot &&
      (runtimeSnapshot.closed ||
        runtimeSnapshot.phase === "disconnected" ||
        runtimeSnapshot.phase === "unavailable" ||
        runtimeSnapshot.awaitingRecovery),
  );
  const liveSnapshotObserved = Boolean(
    liveSnapshotReady &&
      (runtimeSnapshot?.runtime !== undefined ||
        runtimeSnapshot?.runtimes !== undefined),
  );
  const liveRuntime =
    liveSnapshotReady &&
    runtimeSnapshot?.runtime &&
    isExactRuntimeForMember(member, runtimeSnapshot.runtime)
      ? runtimeSnapshot.runtime
      : null;
  const harnessRaw = member.agent?.trim() ?? "";
  const harnessText =
    harnessRaw && harnessRaw !== "human" ? harnessLabel(harnessRaw) : harnessRaw || null;

  const stopped = Boolean(
    liveSnapshotObserved
      ? !liveRuntime ||
          liveRuntime.active === false ||
          liveRuntime.stoppedAt != null ||
          liveRuntime.presence === "offline" ||
          isOperatorStoppedRuntime(liveRuntime)
      : !snapshotDegraded &&
          exactRuntime &&
          (exactRuntime.active === false ||
            exactRuntime.stoppedAt != null ||
            exactRuntime.presence === "offline" ||
            isOperatorStoppedRuntime(exactRuntime)),
  );
  const effectivePresence =
    liveRuntime?.presence ??
    (!snapshotDegraded && !isUnreachablePresence(member.presence)
      ? exactRuntime?.presence
      : undefined) ??
    member.presence;
  const effectiveCompaction =
    compaction &&
    !runtimeSnapshot?.report.invalid &&
    isRuntimeCompactionLive({
      gatewayOffline: offline,
      memberPresence: effectivePresence,
      runtime: runtimeSnapshot ? liveRuntime : exactRuntime,
      runtimePhase: runtimeSnapshot
        ? runtimeSnapshot.closed
          ? "disconnected"
          : runtimeSnapshot.awaitingRecovery && runtimeSnapshot.phase === "ready"
            ? "unavailable"
            : runtimeSnapshot.phase
        : undefined,
      runtimeInvalidatedEpoch: runtimeSnapshot?.compactionInvalidatedEpoch,
      activeEpisode: compaction,
    })
      ? compaction
      : null;
  const state = deriveState({
    offline,
    waitingOnYou,
    waitingRequests,
    compaction: effectiveCompaction,
    presence: effectivePresence,
    stopped,
  });

  const lastSeenTs =
    liveRuntime?.lastHeartbeat ??
    liveRuntime?.startedAt ??
    (!snapshotDegraded ? exactRuntime?.lastHeartbeat ?? exactRuntime?.startedAt ?? null : null);
  const lastSeenLabel = formatLastSeen(lastSeenTs);

  const currentTask = !offline ? member.currentWork?.trim() || null : null;
  // The project is Lens metadata; a runtime folder is not a project.
  const project = member.project?.trim() || null;

  const mode = classifyRuntimeTransport(
    (liveRuntime ?? (!snapshotDegraded ? exactRuntime : null))?.transport,
  );
  const status = PILL[state.tone];
  const roleLabel = resolvedJobRole?.label ?? (member.role?.trim() || null);
  const pending = useSyncExternalStore(
    questions?.subscribe ?? NO_QUESTIONS_SUB,
    questions?.getPendingSnapshot ?? NO_QUESTIONS,
    NO_QUESTIONS,
  );
  const questionRows = pending.filter(
    (row) =>
      row.state === "pending" &&
      row.agentId === member.agentId &&
      row.sessionId === member.sessionId &&
      (row.node ?? undefined) === (remoteNodeOf(member) ?? undefined),
  );
  const questionCount = Math.max(waitingRequests, questionRows.length);
  const firstQuestion = questionRows[0];
  return (
    <div
      className="nx-adp"
      data-testid="nexus-agent-details-peek"
      role="region"
      aria-label={`${member.name} details`}
    >
      <div className="nx-adp-head">
        <NexusWave />
        <span className="nx-adp-avatar" aria-hidden="true">
          <Identicon name={avatarSeed ?? member.name} />
        </span>
        <div className="nx-adp-identity">
          <div className="nx-adp-title-row">
            <span className="nx-adp-name" title={member.name}>
              {remoteNodeOf(member) ? memberShortName(member) : member.name}
            </span>
            <NodeBadge node={remoteNodeOf(member)} />
            {isManager ? <span className="nx-adp-tag">PM</span> : null}
          </div>
          {roleLabel || project ? (
            <div className="nx-adp-subrow">
              {[roleLabel, project].filter(Boolean).join(" · ")}
            </div>
          ) : null}
        </div>
        <StatusPill tone={status} data-state={state.tone} className="nx-adp-state">
          {state.label}
        </StatusPill>
      </div>

      <div className="nx-adp-rows">
        <ListRow
          chevron={Boolean(actions?.session)}
          onClick={actions?.session}
          leading={<ActivityIcon size={17} aria-hidden="true" />}
          title={currentTask ?? (offline ? "Saved session" : state.label)}
          subtitle={
            <>
              {harnessRaw && harnessRaw !== "human" ? <HarnessMark harness={harnessRaw} /> : null}
              {[
                mode === "headed" ? "Headed" : mode === "headless" ? "Headless" : harnessText,
                lastSeenLabel ? `Updated ${lastSeenLabel}` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </>
          }
        />
        {questionCount > 0 ? (
          <ListRow
            chevron={Boolean(actions?.session)}
            onClick={actions?.session}
            leading={<MessageCircle size={17} aria-hidden="true" />}
            title={questionCount === 1 ? "One question" : `${questionCount} questions`}
            subtitle={
              firstQuestion
                ? firstQuestion.method === "elicitation/create"
                  ? firstQuestion.message
                  : `Allow ${firstQuestion.toolCall.title}?`
                : "Waiting on you"
            }
          />
        ) : null}
      </div>

      {onSetJobRole ? (
        <dl className="nx-adp-meta">
          <div className="nx-adp-meta-row nx-adp-meta-row--role">
            <dt className="nx-adp-label">Job role</dt>
            <dd className="nx-adp-value">
            {!offline ? (
              <DropdownMenu modal={false} open={roleMenuOpen} onOpenChange={setRoleMenu}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="nx-adp-role-trigger"
                    aria-label="Job role"
                    disabled={savingRole}
                  >
                    {resolvedJobRole ? (
                      <>
                        <span
                          className="nx-job-role-dot"
                          style={{ backgroundColor: jobRoleColorVar(resolvedJobRole.color) }}
                          aria-hidden="true"
                        />
                        <JobRoleIcon
                          icon={resolvedJobRole.icon}
                          size={12}
                          style={{ color: jobRoleColorVar(resolvedJobRole.color) }}
                        />
                        <span>{resolvedJobRole.label}</span>
                      </>
                    ) : (
                      <span className="nx-adp-muted">Unassigned</span>
                    )}
                    <ChevronDown size={11} className="nx-adp-role-chev" aria-hidden="true" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  sideOffset={4}
                  className="nx-adp-role-menu"
                  aria-label="Select job role"
                >
                  {jobRoles.map((role) => {
                    const selected = Boolean(
                      resolvedJobRole && !resolvedJobRole.custom && resolvedJobRole.id === role.id,
                    );
                    return (
                      <DropdownMenuItem
                        key={role.id}
                        disabled={savingRole}
                        data-checked={selected ? "true" : "false"}
                        onSelect={() => void handleSelectRole(role.id)}
                      >
                        <span className="nx-menu-role-row">
                          <JobRoleIcon
                            icon={role.icon}
                            size={13}
                            style={{ color: jobRoleColorVar(role.color) }}
                          />
                          <span className="nx-menu-role-label">{role.label}</span>
                          {selected ? (
                            <Check size={13} className="nx-menu-role-check" aria-hidden="true" />
                          ) : null}
                        </span>
                      </DropdownMenuItem>
                    );
                  })}
                  {jobRoles.length > 0 ? <DropdownMenuSeparator /> : null}
                  <DropdownMenuItem
                    disabled={savingRole || !member.jobRole?.trim()}
                    onSelect={() => void handleSelectRole(null)}
                  >
                    None (clear)
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : resolvedJobRole ? (
              <span className="nx-adp-role-inline">
                <span
                  className="nx-job-role-dot"
                  style={{ backgroundColor: jobRoleColorVar(resolvedJobRole.color) }}
                  aria-hidden="true"
                />
                <JobRoleIcon
                  icon={resolvedJobRole.icon}
                  size={12}
                  style={{ color: jobRoleColorVar(resolvedJobRole.color) }}
                />
                <span>{resolvedJobRole.label}</span>
              </span>
            ) : (
              <span className="nx-adp-muted">Unassigned</span>
            )}
              {roleSaveError ? (
                <div className="nx-adp-role-error" role="alert">
                  {roleSaveError}
                </div>
              ) : null}
            </dd>
          </div>
        </dl>
      ) : null}

      {actions ? (
        <div className="nx-adp-actions">
          {actions.profile ? (
            <Button className="nx-adp-profile" variant="primary" onClick={actions.profile}>
              <UserRound size={15} aria-hidden="true" />
              View profile
            </Button>
          ) : null}
          {actions.message ? (
            <Button variant="ghost" title="Message" aria-label="Message" onClick={actions.message}>
              <Send size={15} aria-hidden="true" />
            </Button>
          ) : null}
          {actions.menu ? (
            <Button variant="ghost" title="Actions" aria-label="Actions" onClick={actions.menu}>
              <MoreHorizontal size={15} aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function isRoleMenuTarget(target: EventTarget | null): boolean {
  const el =
    target instanceof Element
      ? target
      : ((target as Node | null)?.parentElement ?? null);
  return Boolean(el?.closest(".nx-adp-role-menu"));
}

export function AgentDetailsPeek(props: AgentDetailsPeekProps) {
  const phone = usePhoneLayout();
  if (phone) return props.children;
  return <HoverDetails {...props} />;
}

function HoverDetails({
  suppressOpen = false,
  children,
  ...bodyProps
}: AgentDetailsPeekProps) {
  const [open, setOpen] = useState(false);
  const [roleMenuOpen, setRoleMenuOpen] = useState(false);

  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerWrapRef = useRef<HTMLSpanElement | null>(null);
  const contentWrapRef = useRef<HTMLDivElement | null>(null);
  const triggerHoveredRef = useRef(false);
  const triggerFocusedRef = useRef(false);
  const contentHoveredRef = useRef(false);
  const contentFocusInsideRef = useRef(false);
  const pointerDownOnTriggerRef = useRef(false);
  const suppressFocusOpenRef = useRef(false);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
  }, [clearOpenTimer, clearCloseTimer]);

  const scheduleOpen = useCallback(() => {
    clearCloseTimer();
    if (suppressOpen || openTimerRef.current !== null) return;
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      setOpen(true);
    }, HOVER_CARD_OPEN_DELAY_MS);
  }, [clearCloseTimer, suppressOpen]);

  const scheduleClose = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (
        !triggerHoveredRef.current &&
        !triggerFocusedRef.current &&
        !contentHoveredRef.current &&
        !contentFocusInsideRef.current
      ) {
        setOpen(false);
      }
    }, HOVER_CARD_CLOSE_DELAY_MS);
  }, [clearCloseTimer, clearOpenTimer]);

  useEffect(() => clearTimers, [clearTimers]);

  useEffect(() => {
    if (suppressOpen) {
      clearTimers();
      triggerHoveredRef.current = false;
      triggerFocusedRef.current = false;
      contentHoveredRef.current = false;
      contentFocusInsideRef.current = false;
      setRoleMenuOpen(false);
      setOpen(false);
    }
  }, [clearTimers, suppressOpen]);

  const effectiveOpen = (open || roleMenuOpen) && !suppressOpen;

  return (
    <Popover
      modal={false}
      open={effectiveOpen}
      onOpenChange={(next) => {
        if (suppressOpen && next) return;
        setOpen(next);
      }}
    >
      <PopoverAnchor asChild>
        <span
          ref={triggerWrapRef}
          className="nx-adp-trigger"
          onPointerEnter={(event) => {
            if (event.pointerType !== "mouse" || suppressOpen) return;
            triggerHoveredRef.current = true;
            scheduleOpen();
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== "mouse") return;
            triggerHoveredRef.current = false;
            scheduleClose();
          }}
          onPointerDown={() => {
            pointerDownOnTriggerRef.current = true;
          }}
          onPointerUp={() => {
            pointerDownOnTriggerRef.current = false;
          }}
          onPointerCancel={() => {
            pointerDownOnTriggerRef.current = false;
          }}
          onFocusCapture={() => {
            if (pointerDownOnTriggerRef.current) {
              pointerDownOnTriggerRef.current = false;
              return;
            }
            if (suppressFocusOpenRef.current) {
              return;
            }
            if (!suppressOpen) {
              triggerFocusedRef.current = true;
              clearCloseTimer();
              setOpen(true);
            }
          }}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              triggerFocusedRef.current = false;
              scheduleClose();
            }
          }}
          onKeyDown={(event) => {
            if (effectiveOpen && event.key === "Tab" && !event.shiftKey) {
              const first = contentWrapRef.current?.querySelector<HTMLElement>(
                "button:not(:disabled), a[href], input:not(:disabled), [tabindex]:not([tabindex='-1'])",
              );
              if (first) {
                event.preventDefault();
                clearCloseTimer();
                first.focus({ preventScroll: true });
              }
            }
          }}
          onContextMenu={() => {
            clearTimers();
            triggerHoveredRef.current = false;
            triggerFocusedRef.current = false;
            contentHoveredRef.current = false;
            contentFocusInsideRef.current = false;
            setRoleMenuOpen(false);
            setOpen(false);
          }}
        >
          {children}
        </span>
      </PopoverAnchor>
      {effectiveOpen ? (
        <PopoverContent
          side="right"
          align="start"
          sideOffset={8}
          className="nx-agent-details-peek-popover"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            if (!contentFocusInsideRef.current) {
              event.preventDefault();
            }
          }}
          onPointerEnter={() => {
            contentHoveredRef.current = true;
            clearCloseTimer();
          }}
          onPointerLeave={() => {
            contentHoveredRef.current = false;
            scheduleClose();
          }}
          onFocusCapture={(event) => {
            if (event.currentTarget.contains(event.target as Node | null)) {
              contentFocusInsideRef.current = true;
              clearCloseTimer();
            }
          }}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              contentFocusInsideRef.current = false;
              scheduleClose();
            }
          }}
          onKeyDown={(event) => {
            if (event.key !== "Tab" || roleMenuOpen) return;
            const controls = Array.from(
              contentWrapRef.current?.querySelectorAll<HTMLElement>(
                "button:not(:disabled), a[href], input:not(:disabled), [tabindex]:not([tabindex='-1'])",
              ) ?? [],
            ).filter((el) => !el.closest("[hidden],[inert]"));
            const index = controls.indexOf(document.activeElement as HTMLElement);
            const next = controls[index + (event.shiftKey ? -1 : 1)];
            if (next) {
              event.preventDefault();
              next.focus({ preventScroll: true });
              return;
            }
            if (event.shiftKey) {
              event.preventDefault();
              suppressFocusOpenRef.current = true;
              triggerWrapRef.current
                ?.querySelector<HTMLElement>(
                  "button:not(:disabled), [tabindex]:not([tabindex='-1']), a[href]",
                )
                ?.focus({ preventScroll: true });
              suppressFocusOpenRef.current = false;
              return;
            }
            // Forward Tab past the last peek control exits the non-modal peek
            // in anchor-relative order instead of looping inside Radix FocusScope.
            event.preventDefault();
            const triggerEl = triggerWrapRef.current?.querySelector<HTMLElement>(
              "button:not(:disabled), [tabindex]:not([tabindex='-1']), a[href]",
            );
            const docControls = Array.from(
              document.querySelectorAll<HTMLElement>(
                "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])",
              ),
            ).filter(
              (el) =>
                el.tabIndex >= 0 &&
                !el.closest("[hidden],[inert]") &&
                !contentWrapRef.current?.contains(el),
            );
            const triggerIdx = triggerEl ? docControls.indexOf(triggerEl) : -1;
            const afterTrigger =
              triggerIdx >= 0 ? (docControls[triggerIdx + 1] ?? null) : null;
            clearTimers();
            triggerHoveredRef.current = false;
            triggerFocusedRef.current = false;
            contentHoveredRef.current = false;
            contentFocusInsideRef.current = false;
            setOpen(false);
            afterTrigger?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(event) => {
            if (roleMenuOpen) {
              event.preventDefault();
              return;
            }
            const shouldReturnFocus = contentFocusInsideRef.current;
            clearTimers();
            contentHoveredRef.current = false;
            contentFocusInsideRef.current = false;
            setOpen(false);
            if (shouldReturnFocus) {
              suppressFocusOpenRef.current = true;
              triggerWrapRef.current
                ?.querySelector<HTMLElement>(
                  "button, [tabindex]:not([tabindex='-1']), a[href]",
                )
                ?.focus({ preventScroll: true });
              suppressFocusOpenRef.current = false;
            }
          }}
          onPointerDownOutside={(event) => {
            if (isRoleMenuTarget(event.target)) {
              event.preventDefault();
            }
          }}
          onFocusOutside={(event) => {
            if (isRoleMenuTarget(event.target)) {
              event.preventDefault();
            }
          }}
        >
          <div ref={contentWrapRef}>
            <AgentDetailsPeekBody
              {...bodyProps}
              onRoleMenuOpenChange={setRoleMenuOpen}
            />
          </div>
        </PopoverContent>
      ) : null}
    </Popover>
  );
}
