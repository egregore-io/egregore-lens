import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ArrowRight,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  CornerDownRight,
  Diamond,
  FileText,
  Folder,
  HeartPulse,
  KeyRound,
  MessageSquare,
  MessageSquareWarning,
  PanelRight,
  Pencil,
  Shield,
  TerminalSquare,
  Unplug,
  UserRound,
  X,
} from "lucide-react";
import type { AgentHealthAlert, WaitingAgentRequest } from "@/ports/attention";
import { fireUserAction } from "@/stores/userActions";
import {
  useHeldControlPressGuard,
  WaitingControlRequest,
} from "@/ui/features/chat/composer/AuxiliaryChatBar";
import { usePhoneBanner } from "../notifications/PhoneBanner";
import { Toast } from "@/ui/design/patterns";
import { Button, IconButton, Identicon, ProjectMark } from "@/ui/design/primitives";
import "./waitingAgentRequests.css";

const KIND_MARKS = {
  command: { icon: TerminalSquare, label: "Wants to run a command" },
  edit: { icon: Pencil, label: "Wants to edit a file" },
  question: { icon: CircleHelp, label: "Question" },
  form: { icon: FileText, label: "Form from an MCP server" },
  "sign-in": { icon: KeyRound, label: "Sign-in needed" },
  permission: { icon: Shield, label: "Permission request" },
};

function KindMark({ request }: { request: WaitingAgentRequest }) {
  const { kind, control } = request;
  const { icon: Icon, label: kindLabel } = KIND_MARKS[kind];
  const pickAny = kind === "question"
    && control.presentation?.formPrompt?.fields.some((field) => field.type === "multi");
  const label = pickAny ? "Question, pick any" : kindLabel;
  return (
    <span className="lens-waiting-kind" data-kind={kind} role="img" aria-label={label} title={label}>
      <Icon aria-hidden="true" />
    </span>
  );
}

function HarnessMark({ agent }: Pick<WaitingAgentRequest, "agent">) {
  return (
    <span className="lens-waiting-harness" role="img" aria-label={agent.harnessLabel} title={agent.harnessLabel}>
      {agent.harnessMark ?? (agent.harnessLabel === "Antigravity" ? "ag" : agent.harnessLabel.slice(0, 2))}
    </span>
  );
}

function AgentAvatar({ agent }: { agent: WaitingAgentRequest["agent"] | NonNullable<WaitingAgentRequest["agent"]["parent"]> }) {
  return (
    <span className="lens-waiting-avatar" role="img" aria-label={agent.name} title={agent.name}>
      <Identicon seed={agent.seed ?? agent.name} />
    </span>
  );
}

function ProjectIdentity({ project }: Pick<WaitingAgentRequest, "project">) {
  return project ? (
    <ProjectMark className="lens-waiting-project" name={project.name} glyph={project.glyph} color={project.color} title={project.name} />
  ) : null;
}

function WaitAge({ openedAtMs, now }: Pick<WaitingAgentRequest, "openedAtMs"> & { now: number }) {
  const minutes = Math.max(0, Math.floor((now - openedAtMs) / 60_000));
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  const age = hours > 0 ? `${hours}h${remainder ? ` ${remainder}m` : ""}` : minutes > 0 ? `${minutes}m` : "now";
  return (
    <span className="lens-waiting-age" title={minutes ? `Waiting ${age}` : "Just requested"}>
      {age}
    </span>
  );
}

function useWaitClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, [active]);
  return now;
}

function requestsByAge(requests: readonly WaitingAgentRequest[]) {
  return [...requests].sort((a, b) => a.openedAtMs - b.openedAtMs);
}

function RequestTitle({ request, prompt = false }: { request: WaitingAgentRequest; prompt?: boolean }) {
  const { kind, control, title } = request;
  const details = control.presentation?.details;
  const diffs = kind === "edit" ? details?.diffLines : undefined;
  const adds = diffs?.filter((line) => line.kind === "add").length;
  const dels = diffs?.filter((line) => line.kind === "del").length;
  const command = kind === "command" ? details?.command ?? title : undefined;
  return (
    <>
      <span className="lens-waiting-title" data-mono={kind === "command" || kind === "edit"}>
        {command ? `${prompt && !command.startsWith("$ ") ? "$ " : ""}${command}` : title}
      </span>
      {!!diffs?.length && (
        <span className="lens-waiting-diff" aria-label={`${adds} additions, ${dels} deletions`}>
          <span>+{adds}</span>
          <span>−{dels}</span>
        </span>
      )}
    </>
  );
}

const STEP_ICON = { agent: MessageSquare, tool: TerminalSquare, user: UserRound };

function ContextPeek({ request }: { request: WaitingAgentRequest }) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const last = request.lastMessage ?? request.steps?.filter((step) => step.kind === "agent").pop()?.text;
  const steps = request.steps?.length ? request.steps : last ? [{ kind: "agent", text: last } as const] : [];
  if (!steps.length) return null;
  const label = request.contextTiming === "recent"
    ? `Recent context from ${request.agent.name}`
    : `What ${request.agent.name} was doing before asking`;
  return (
    <div className="lens-waiting-peek">
      <button
        type="button"
        className="lens-waiting-peek-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        aria-label={label}
        title={label}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRight aria-hidden="true" />
        {!expanded && <span className="lens-waiting-peek-last">{last ?? "Context"}</span>}
      </button>
      {expanded && (
        <ul id={panelId} className="lens-waiting-peek-steps">
          {steps.map(({ kind, text }, index) => {
            const Icon = STEP_ICON[kind];
            const description = kind === "user" ? "You said" : `${request.agent.name} ${kind === "agent" ? "said" : "ran"}`;
            return (
              <li key={index} data-kind={kind} title={description}>
                <Icon aria-hidden="true" />
                <span>{text}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

type ToastSelection = {
  keys: readonly string[];
  active: string | null;
  dismissed: boolean;
};

function reconcileToast(selection: ToastSelection, keys: readonly string[]): ToastSelection {
  const previous = new Set(selection.keys);
  const newestArrival = keys.filter((key) => !previous.has(key)).pop();
  if (!keys.length || newestArrival !== undefined) {
    return { keys, active: newestArrival ?? null, dismissed: false };
  }
  const active = selection.active && keys.includes(selection.active)
    ? selection.active
    : selection.keys.slice(selection.keys.indexOf(selection.active ?? "") + 1).find((key) => keys.includes(key))
      ?? keys[keys.length - 1]!;
  return { ...selection, keys, active };
}

// Preserve a partially typed answer while minimized or paging through offers.
// A settled request drops out of the keyed list, taking its local draft with it.
function PhoneAnswer({ request, visible }: { request: WaitingAgentRequest; visible: boolean }) {
  const [visited, setVisited] = useState(false);
  const guard = useHeldControlPressGuard();
  if (visible && !visited) setVisited(true);
  if (!visited && !visible) return null;
  return (
    <div hidden={!visible}>
      <WaitingControlRequest request={request.control} pressGuard={guard}
        submitLabel={request.kind === "question" ? "Send" : "Submit"}
        answerSingleChoice={request.kind === "question"} />
    </div>
  );
}

export function WaitingAgentToast({
  requests,
  onOpenRequest,
}: {
  requests: readonly WaitingAgentRequest[];
  onOpenRequest(requestKey: string): void;
}) {
  const phone = usePhoneBanner();
  const [reviewing, setReviewing] = useState<string | null>(null);
  const ordered = useMemo(() => requestsByAge(requests), [requests]);
  const keys = useMemo(() => ordered.map((request) => request.key), [ordered]);
  const [selection, setSelection] = useState<ToastSelection>(() => ({ keys, active: keys[keys.length - 1] ?? null, dismissed: false }));
  let current = selection;
  if (selection.keys.length !== keys.length || selection.keys.some((key, index) => key !== keys[index])) {
    current = reconcileToast(selection, keys);
    // New arrivals can update the count but cannot replace an open decision.
    if (phone && reviewing && keys.includes(reviewing)) current.active = reviewing;
    else if (reviewing) setReviewing(null);
    setSelection(current);
  }
  const index = ordered.findIndex((request) => request.key === current.active);
  const request = current.dismissed ? undefined : ordered[index];
  const now = useWaitClock(Boolean(request));
  const pressGuard = useHeldControlPressGuard();
  const avatarsRef = useRef<HTMLDivElement>(null);
  const activeAvatarRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const container = avatarsRef.current;
    const button = activeAvatarRef.current;
    if (!container || !button) return;
    const outer = container.getBoundingClientRect();
    const inner = button.getBoundingClientRect();
    if (inner.left < outer.left) container.scrollLeft -= outer.left - inner.left;
    if (inner.right > outer.right) container.scrollLeft += inner.right - outer.right;
  }, [current.active, reviewing]);

  if (!request) return null;
  const total = ordered.length;
  const select = (key: string) => {
    if (phone) setReviewing(key);
    setSelection({ ...current, active: key });
  };
  const step = (direction: number) => select(ordered[(index + direction + total) % total]!.key);
  const permission = request.kind === "command" || request.kind === "edit" || request.kind === "permission";
  const inline = permission && (request.toastActions?.length || request.quickActions?.allow || request.quickActions?.deny);
  const guardedOpenProps = (action: "see" | "answer") => ({
    onPointerDown: () => pressGuard.beginPress(request.key, action, { kind: "pointer" }),
    onMouseDown: () => pressGuard.beginPress(request.key, action, { kind: "pointer" }),
    onKeyDown: (event: ReactKeyboardEvent) => {
      const key = event.key === "Spacebar" ? " " : event.key;
      if (key !== " " && key !== "Enter") return;
      if (event.repeat) {
        event.preventDefault();
        return;
      }
      pressGuard.beginPress(request.key, action, { kind: "key", key });
    },
    onClick: () => {
      if (!pressGuard.consumeClick(request.key, action)) return;
      onOpenRequest(request.key);
    },
  });
  const question = phone && (request.kind === "question" || request.kind === "form");
  const fields = request.control.presentation?.formPrompt?.fields;
  const repeatedTitle = question && fields?.length === 1 && fields[0]?.label === request.title;
  const compact = phone && reviewing !== request.key;
  return (
    <Toast className={compact ? "lens-waiting-toast lens-phone-compact" : "lens-waiting-toast"} aria-label="Agents waiting">
      {compact && (
        <button type="button" className="lens-phone-review"
          aria-label={`Review ${request.agent.name} · ${request.title} (${total} pending)`}
          onClick={() => setReviewing(request.key)}>
          <KindMark request={request} />
          <span className="u-truncate">{request.agent.name} · {request.title}</span>
          <span className="lens-waiting-spacer" />
          {total > 1 && <span>+{total - 1}</span>}
          <ChevronRight size={16} />
        </button>
      )}
      {!compact && (
        <>
          <div className="lens-waiting-switcher">
            <div className="lens-waiting-switcher-avatars" ref={avatarsRef}>
              {ordered.map(({ agent, key, title }) => (
                <Button
                  key={key}
                  ref={key === request.key ? activeAvatarRef : undefined}
                  variant="ghost"
                  size="icon-xs"
                  className="lens-waiting-switcher-avatar"
                  aria-label={`${agent.name} · ${title}`}
                  aria-pressed={key === request.key}
                  title={`${agent.name} · ${title}`}
                  onClick={() => select(key)}
                >
                  <span className="lens-waiting-switcher-ring"><AgentAvatar agent={agent} /></span>
                </Button>
              ))}
            </div>
            <span className="lens-waiting-spacer" />
            {total > 1 && (
              <>
                <IconButton variant="ghost" size="icon-xs" aria-label="Previous" title="Previous" onClick={() => step(-1)}>
                  <ChevronLeft aria-hidden="true" />
                </IconButton>
                <span className="lens-waiting-position">{index + 1}/{total}</span>
                <IconButton variant="ghost" size="icon-xs" aria-label="Next" title="Next" onClick={() => step(1)}>
                  <ChevronRight aria-hidden="true" />
                </IconButton>
              </>
            )}
            {phone && (
              <IconButton variant="ghost" size="icon-xs" aria-label="Hide" title="Hide until the next request"
                onClick={() => {
                  setReviewing(null);
                  setSelection({ ...current, dismissed: true });
                }}>
                <X aria-hidden="true" />
              </IconButton>
            )}
            <IconButton
              variant="ghost"
              size="icon-xs"
              aria-label={phone ? "Minimize" : "Hide"}
              title={phone ? "Minimize" : "Hide. They stay in Needs you until answered."}
              onClick={() => phone ? setReviewing(null) : setSelection({ ...current, dismissed: true })}
            >
              {phone ? <ChevronDown aria-hidden="true" /> : <X aria-hidden="true" />}
            </IconButton>
          </div>
          <div className="lens-waiting-toast-header">
            <KindMark request={request} />
            <span className="lens-waiting-agent-name" title={request.agent.name}>{request.agent.name}</span>
            {request.agent.parent && <ParentChip name={request.agent.parent.name} />}
            <HarnessMark agent={request.agent} />
            <span className="lens-waiting-spacer" />
            <ProjectIdentity project={request.project} />
            <WaitAge openedAtMs={request.openedAtMs} now={now} />
          </div>
          {!repeatedTitle && <div className="lens-waiting-toast-title"><RequestTitle request={request} prompt /></div>}
          <ContextPeek key={request.key} request={request} />
        </>
      )}
      {phone && ordered.map(row =>
        (row.kind === "question" || row.kind === "form") && row.control.presentation?.formPrompt?.fields.length
          ? <PhoneAnswer key={row.key} request={row} visible={reviewing === row.key} />
          : null,
      )}
      {!compact && !(question && fields?.length) && <div className="lens-waiting-toast-actions">
        {inline ? (
          <>
            <WaitingControlRequest request={request.control} pressGuard={pressGuard}
              quickActions={request.toastActions?.length ? { offered: request.toastActions } : request.quickActions} />
            <span className="lens-waiting-spacer" />
            <IconButton
              key={`${request.key}:see`}
              variant="ghost"
              size="icon-xs"
              aria-label="See it in Needs you"
              title="See it in Needs you"
              {...guardedOpenProps("see")}
            >
              <ArrowRight aria-hidden="true" />
            </IconButton>
          </>
        ) : (
          <Button
            key={`${request.key}:answer`}
            className="lens-waiting-toast-answer"
            variant="primary"
            size="xs"
            {...guardedOpenProps("answer")}
          >
            <ArrowRight aria-hidden="true" />
            Answer
          </Button>
        )}
      </div>}
    </Toast>
  );
}

const GROUP_HEADINGS = {
  agents: { icon: MessageSquareWarning, label: "Agents waiting" },
  health: { icon: HeartPulse, label: "Agent health" },
  decisions: { icon: Diamond, label: "Decisions, reviews and tickets" },
};

export function NeedsYouGroupHeading({ kind, count }: { kind: keyof typeof GROUP_HEADINGS; count: number }) {
  const { icon: Icon, label } = GROUP_HEADINGS[kind];
  return (
    <h3 className="lens-waiting-group-heading" data-kind={kind}>
      <Icon aria-hidden="true" />
      {label}
      <span>{count}</span>
    </h3>
  );
}

const HEALTH_MARKS = {
  setup: { icon: KeyRound, label: "Needs setup or sign-in" },
  unreachable: { icon: Unplug, label: "Not taking input" },
};

/** Agents that cannot go on until the person fixes their state (T-480 item 4). Nothing
 * is answered from here: the row opens the agent's own session lane. */
export function AgentHealthGroup({ alerts }: { alerts: readonly AgentHealthAlert[] }) {
  const now = useWaitClock(alerts.length > 0);
  if (!alerts.length) return null;
  return (
    <section className="lens-waiting-group" aria-label="Agent health" data-testid="agent-health-group">
      <NeedsYouGroupHeading kind="health" count={alerts.length} />
      <ul className="lens-waiting-rows">
        {alerts.map((alert) => {
          const { icon: Icon, label } = HEALTH_MARKS[alert.kind];
          return (
            <li key={alert.key} className="lens-waiting-row lens-health-row" data-kind={alert.kind}>
              <div className="lens-waiting-row-header">
                <div className="lens-waiting-row-toggle lens-health-row-main" title={alert.detail}>
                  <span className="lens-waiting-kind" data-kind={alert.kind} role="img" aria-label={label} title={label}>
                    <Icon aria-hidden="true" />
                  </span>
                  <span className="lens-waiting-row-agent">
                    <AgentAvatar agent={alert.agent} />
                    <HarnessMark agent={alert.agent} />
                  </span>
                  <span className="lens-waiting-title">{alert.title}</span>
                  <WaitAge openedAtMs={alert.sinceMs} now={now} />
                </div>
                {alert.open && (
                  <Button
                    className="lens-health-row-open"
                    size="xs"
                    variant="outline"
                    title={`Open ${alert.agent.name}’s lane`}
                    onClick={() => fireUserAction(() => alert.open?.(), {
                      area: "attention", action: "health.open", message: `Could not open ${alert.agent.name}.`,
                    })}
                  >
                    <MessageSquare aria-hidden="true" />
                    Open
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ParentChip({ name }: { name: string }) {
  return (
    <span className="lens-waiting-parent-chip" title={`A helper started by ${name}`}>
      <CornerDownRight aria-hidden="true" />
      <span>{name}</span>
    </span>
  );
}

function AlwaysAllow({ request }: { request: WaitingAgentRequest }) {
  const offer = request.ruleOffer;
  if (!offer) return null;
  const label = offer.commandLabel ?? request.title;
  return (
    <Button
      className="lens-waiting-always"
      variant="outline"
      size="xs"
      disabled={request.control.answering}
      title={`Saves a rule: ${request.agent.name} may run ${label} in ${request.project?.name ?? offer.projectId} without asking`}
      onClick={() => {
        fireUserAction(async () => {
          const result = await offer.confirm();
          if (result.status !== "answered" && result.status !== "already_settled") {
            throw new Error("Could not save the approval rule.");
          }
        }, { area: "control", action: "always-allow", message: "Could not save the approval rule." });
      }}
    >
      <CheckCheck aria-hidden="true" />
      Always for <code>{label}</code>
    </Button>
  );
}

function WaitingAgentRow({
  request,
  open,
  focus,
  onToggle,
  now,
  pressGuard,
}: {
  request: WaitingAgentRequest;
  open: boolean;
  focus: { key: string } | null;
  onToggle(): void;
  now: number;
  pressGuard: ReturnType<typeof useHeldControlPressGuard>;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const detailId = useId();
  const { agent } = request;
  const path = request.control.presentation?.details?.path;
  const { workingDirectory } = request;
  useEffect(() => {
    if (focus?.key !== request.key) return;
    const button = buttonRef.current;
    button?.scrollIntoView?.({ block: "nearest" });
    button?.focus({ preventScroll: true });
  }, [focus, request.key]);
  return (
    <li
      className="lens-waiting-row"
      data-open={open}
      onKeyDown={(event) => {
        if (!open || event.defaultPrevented || event.key !== "Escape") return;
        event.stopPropagation();
        onToggle();
        buttonRef.current?.focus();
      }}
    >
      <div className="lens-waiting-row-header">
        <button
          ref={buttonRef}
          type="button"
          className="lens-waiting-row-toggle"
          aria-expanded={open}
          aria-controls={detailId}
          onClick={onToggle}
        >
          <ChevronRight className="lens-waiting-row-chevron" aria-hidden="true" />
          <KindMark request={request} />
          <span className="lens-waiting-row-agent">
            {agent.parent ? (
              <span className="lens-waiting-parent-avatar">
                <AgentAvatar agent={agent.parent} />
                <CornerDownRight aria-hidden="true" />
                <AgentAvatar agent={agent} />
              </span>
            ) : <AgentAvatar agent={agent} />}
            <HarnessMark agent={agent} />
          </span>
          <RequestTitle request={request} />
          <ProjectIdentity project={request.project} />
          <WaitAge openedAtMs={request.openedAtMs} now={now} />
        </button>
        {request.openLane && (
          <IconButton
            className="lens-waiting-row-side"
            size="icon-xs"
            variant="ghost"
            aria-label="Open in the side panel"
            title={`Open ${agent.name}’s chat in the side panel`}
            onClick={() => request.openLane?.()}
          >
            <PanelRight aria-hidden="true" />
          </IconButton>
        )}
      </div>
      {open && (
        <div className="lens-waiting-row-detail" data-kind={request.kind} id={detailId}>
          <div className="lens-waiting-row-ask">
            <AgentAvatar agent={agent} />
            <div>
              <div className="lens-waiting-row-byline">
                <strong>{agent.name}</strong>
                {agent.parent && <ParentChip name={agent.parent.name} />}
                {workingDirectory && (
                  <span className="lens-waiting-parent-chip" title="Working folder">
                    <Folder aria-hidden="true" />
                    <span>{workingDirectory}</span>
                  </span>
                )}
                {path && (
                  <span className="lens-waiting-parent-chip" title={path}>
                    <Pencil aria-hidden="true" />
                    <span>{path}</span>
                  </span>
                )}
              </div>
              {request.control.instructions && <p>{request.control.instructions}</p>}
            </div>
          </div>
          <ContextPeek request={request} />
          <WaitingControlRequest
            request={request.control}
            pressGuard={pressGuard}
            approvalActions={request.quickActions}
            alwaysAction={request.ruleOffer && <AlwaysAllow request={request} />}
            submitLabel={request.kind === "form" ? "Submit" : request.kind === "question" ? "Send" : undefined}
            answerSingleChoice={request.kind === "question"}
          />
        </div>
      )}
    </li>
  );
}

export function WaitingAgentGroup({
  requests,
  focusRequest,
  openKey: controlledKey,
  onOpenChange,
}: {
  requests: readonly WaitingAgentRequest[];
  focusRequest?: { key: string } | null;
  openKey?: string | null;
  onOpenChange?(key: string | null): void;
}) {
  const ordered = useMemo(() => requestsByAge(requests), [requests]);
  const now = useWaitClock(ordered.length > 0);
  const pressGuard = useHeldControlPressGuard();
  const [opened, setOpened] = useState<{ key: string | null; focus: typeof focusRequest }>({ key: null, focus: undefined });
  const pendingFocus = focusRequest && opened.focus !== focusRequest ? focusRequest.key : opened.key;
  const openKey = controlledKey !== undefined ? controlledKey : pendingFocus;
  if (controlledKey === undefined && focusRequest !== opened.focus) {
    setOpened({ key: openKey, focus: focusRequest });
  }

  if (!ordered.length) return null;
  return (
    <section className="lens-waiting-group" aria-label="Agents waiting">
      <NeedsYouGroupHeading kind="agents" count={ordered.length} />
      <ul className="lens-waiting-rows">
        {ordered.map((request) => (
          <WaitingAgentRow
            key={request.key}
            request={request}
            open={request.key === openKey}
            focus={focusRequest ?? null}
            onToggle={() => {
              const key = openKey === request.key ? null : request.key;
              if (controlledKey === undefined) setOpened({ key, focus: focusRequest });
              onOpenChange?.(key);
            }}
            now={now}
            pressGuard={pressGuard}
          />
        ))}
      </ul>
    </section>
  );
}
