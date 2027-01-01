import { humanProjectName } from "@/lib/humanLabels";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  CheckCheck,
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
} from "lucide-react";
import type { AgentHealthAlert, WaitingAgentRequest } from "@/ports/attention";
import { fireUserAction } from "@/stores/userActions";
import {
  useHeldControlPressGuard,
  WaitingControlRequest,
} from "@/ui/features/chat/composer/AuxiliaryChatBar";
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

function RequestTitle({ request }: { request: WaitingAgentRequest }) {
  const { kind, control, title } = request;
  const details = control.presentation?.details;
  const diffs = kind === "edit" ? details?.diffLines : undefined;
  const adds = diffs?.filter((line) => line.kind === "add").length;
  const dels = diffs?.filter((line) => line.kind === "del").length;
  const command = kind === "command" ? details?.command ?? title : undefined;
  return (
    <>
      <span className="lens-waiting-title" data-mono={kind === "command" || kind === "edit"}>
        {command ?? title}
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

/** Agents that cannot go on until the person fixes their state (item 4). Nothing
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
      title={`Saves a rule: ${request.agent.name} may run ${label} in ${humanProjectName(request.project?.name, offer.projectId)} without asking`}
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

/** What an agent asks, what led to it, and every way to answer it: the body of its row. */
export function WaitingAgentAnswer({ request, pressGuard, embedded = false }: {
  request: WaitingAgentRequest;
  /** Inside a card that says who asks and what for. */
  embedded?: boolean;
  /** One for the whole list: a press held on one request never answers the next. */
  pressGuard: ReturnType<typeof useHeldControlPressGuard>;
}) {
  const { agent, workingDirectory } = request;
  const path = request.control.presentation?.details?.path;
  const places = <>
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
  </>;
  return (
    <>
      {embedded ? (agent.parent || workingDirectory || path) && <div className="lens-waiting-row-byline">{places}</div> : (
        <div className="lens-waiting-row-ask">
          <AgentAvatar agent={agent} />
          <div>
            <div className="lens-waiting-row-byline">
              <strong>{agent.name}</strong>
              {places}
            </div>
            {request.control.instructions && <p>{request.control.instructions}</p>}
          </div>
        </div>
      )}
      <ContextPeek request={request} />
      <WaitingControlRequest
        request={request.control}
        pressGuard={pressGuard}
        approvalActions={request.quickActions}
        alwaysAction={request.ruleOffer && <AlwaysAllow request={request} />}
        submitLabel={request.kind === "form" ? "Submit" : request.kind === "question" ? "Send" : undefined}
        answerSingleChoice={request.kind === "question"}
      />
    </>
  );
}

export const waitingRequestLabel = (request: WaitingAgentRequest) => KIND_MARKS[request.kind].label;

function WaitingAgentRow({
  request,
  open,
  onToggle,
  now,
  pressGuard,
}: {
  request: WaitingAgentRequest;
  open: boolean;
  onToggle(): void;
  now: number;
  pressGuard: ReturnType<typeof useHeldControlPressGuard>;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const detailId = useId();
  const { agent } = request;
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
            onClick={() => request.openLane?.(undefined, true)}
          >
            <PanelRight aria-hidden="true" />
          </IconButton>
        )}
      </div>
      {open && (
        <div className="lens-waiting-row-detail" data-kind={request.kind} id={detailId}>
          <WaitingAgentAnswer request={request} pressGuard={pressGuard} />
        </div>
      )}
    </li>
  );
}

export function WaitingAgentGroup({
  requests,
  openKey: controlledKey,
  onOpenChange,
}: {
  requests: readonly WaitingAgentRequest[];
  /** Controlled open row; absent: the group keeps its own. */
  openKey?: string | null;
  onOpenChange?(key: string | null): void;
}) {
  const ordered = useMemo(() => requestsByAge(requests), [requests]);
  const now = useWaitClock(ordered.length > 0);
  const pressGuard = useHeldControlPressGuard();
  const [ownKey, setOwnKey] = useState<string | null>(null);
  const openKey = controlledKey !== undefined ? controlledKey : ownKey;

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
            onToggle={() => {
              const key = openKey === request.key ? null : request.key;
              if (controlledKey === undefined) setOwnKey(key);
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
