// Overview: what the agent runs on, its current task, usage, the exact
// session, its identity and its project memberships.
import { formatSupportDetails } from "@/lib/humanLabels";
import { BarFill } from "@/ui/design/motion/Rolls";
import { useState, type ReactNode } from "react";
import { Briefcase, ChevronRight, ChevronsUpDown, CircleUserRound, SquareTerminal } from "lucide-react";
import type { NexusUi } from "../../runtime";
import type { NexusSnapshot } from "../../store";
import { harnessKind, harnessLabel, isRemoteMember, type NexusMember } from "../../model";
import { classifyRuntimeTransport } from "../../sessionRuntimeMode";
import { formatRelativeSeen } from "../../linksApi";
import { HarnessMark } from "../HarnessMark";
import { AgentProxyField } from "../AccountSignIn";
import { memberBinding } from "../AgentActionsMenu";
import type { AgentAccounts } from "../agentShared";
import { agentStatus } from "../kit";
import { AccountDialog } from "./AccountDialog";
import { originLabel } from "./ProfileHeader";
import { Heading, LinkButton, Note, Pair, Row, Socket, Unreported } from "./ProfileParts";
import { stamp, type LoginView, type ProfileSession } from "./profileSession";

function Meter({ label, percent, detail }: { label: string; percent: number | undefined; detail: string }) {
  const value = percent === undefined ? null : Math.max(0, Math.min(100, Math.round(percent)));
  return (
    <div className="nx-pf-meter">
      <div>
        {label}
        {value === null ? null : <b>{value}%</b>}
      </div>
      {value === null ? null : (
        <span role="meter" aria-label={`${label} remaining`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
          <BarFill percent={value} />
        </span>
      )}
      <small>{detail}</small>
    </div>
  );
}

function Usage({ session }: { session: ProfileSession }) {
  const { context, usage } = session.telemetry;
  const windows = usage.windows ?? [];
  const known = context.remainingPercent !== undefined || Boolean(context.summary) || windows.length > 0 || session.output;
  return (
    <>
      <Heading extra={usage.note ?? context.note ? <small title={usage.note ?? context.note}>Reported by the session</small> : null}>
        Usage
      </Heading>
      <div className="nx-pf-meters" data-testid="nexus-profile-usage">
        <Meter label="Context" percent={context.remainingPercent} detail={context.summary ?? context.state} />
        {windows.map((w) => (
          <Meter
            key={w.id}
            label={w.label.charAt(0).toUpperCase() + w.label.slice(1)}
            percent={w.remainingPercent}
            detail={[
              w.remainingPercent === undefined ? w.summary : null,
              w.resetsAt ? `Resets ${stamp(Date.parse(w.resetsAt))}` : "Reset not reported",
            ].filter(Boolean).join(" · ")}
          />
        ))}
        {windows.length ? null : <Meter label="Account limits" percent={undefined} detail={usage.state} />}
        <div className="nx-pf-meter">
          <div>Output</div>
          {session.output ? <b>{session.output.value}</b> : null}
          <small>{session.output ? session.output.scope : "Not reported"}</small>
        </div>
      </div>
      {known ? <Note>Percentages show what is left. Limits belong to the account the session reports.</Note> : null}
    </>
  );
}

export function OverviewTab({
  ui,
  snapshot,
  member: m,
  session,
  accounts,
  login,
  onChanged,
  projects,
  rules,
  onManageProjects,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  member: NexusMember;
  session: ProfileSession;
  accounts: AgentAccounts;
  login: LoginView;
  onChanged: () => void;
  projects: ReactNode;
  rules?: ReactNode;
  onManageProjects: () => void;
}) {
  const [switching, setSwitching] = useState(false);
  const offline = Boolean(snapshot.gatewayOffline);
  const local = !isRemoteMember(m) && Boolean(m.agentId);
  const { runtime, model } = session;
  const mode = classifyRuntimeTransport(runtime?.transport);
  const face = mode === "headed" ? "Headed" : mode === "headless" ? "Headless" : null;
  const started = stamp(runtime?.startedAt);
  const beat = runtime?.lastHeartbeat ? formatRelativeSeen(runtime.lastHeartbeat, Date.now(), "words") : null;
  const configured = login.configured
    ?? (accounts.accounts === undefined ? "Checking…" : accounts.accounts === null ? "Accounts are unavailable" : "No account");
  return (
    <div data-testid="nexus-profile-overview">
      <Heading>Runs on</Heading>
      <div className="nx-pf-slots">
        <div className="nx-pf-slot" title="Nexus cannot change an agent’s harness yet.">
          <Socket><HarnessMark harness={m.agent} size={20} decorative /></Socket>
          <span className="nx-pf-rowtext">
            <small>Harness</small>
            <b>{harnessLabel(m.agent)}</b>
          </span>
        </div>
        {local ? (
          <button type="button" className="nx-pf-slot" aria-label={`Configured account: ${configured}`} aria-haspopup="dialog" onClick={() => setSwitching(true)}>
            <Socket><CircleUserRound size={20} /></Socket>
            <span className="nx-pf-rowtext">
              <small>Configured account</small>
              <b>{configured}</b>
            </span>
            <ChevronsUpDown size={15} aria-hidden="true" />
          </button>
        ) : (
          <div className="nx-pf-slot">
            <Socket><CircleUserRound size={20} /></Socket>
            <span className="nx-pf-rowtext">
              <small>Configured account</small>
              <b>Managed on its own machine</b>
            </span>
          </div>
        )}
      </div>
      <Row
        icon={<Briefcase size={17} />}
        title={m.currentWork?.trim() || (offline ? "Unknown while offline" : "No current task")}
        detail="Current task"
        testId="nexus-profile-task"
      />
      <Usage session={session} />
      <div className="nx-pf-details">
        <section>
          <Heading>{offline ? "Saved session" : "Current session"}</Heading>
          <button type="button" className="nx-pf-row" onClick={() => ui.openAgentSession(m.name, memberBinding(m))}>
            <Socket><SquareTerminal size={17} /></Socket>
            <span className="nx-pf-rowtext">
              <b>{[harnessLabel(m.agent), face].filter(Boolean).join(" · ")}</b>
              <small>{started ? `Since ${started}` : offline ? "Open the saved conversation" : agentStatus(m.presence).label}</small>
            </span>
            <span className="nx-pf-rowend"><ChevronRight size={15} aria-hidden="true" /></span>
          </button>
          <Pair label={model.sourceLabel === "response" ? "Model in use" : model.sourceLabel === "configured" ? "Configured model" : "Model"}>
            {model.modelLabel ? (
              <>{model.modelLabel}{model.historical ? <small> · last known</small> : null}</>
            ) : <Unreported />}
          </Pair>
          <Pair label="Reasoning effort">{model.effortLabel ?? <Unreported />}</Pair>
          <Pair label="Last heartbeat">
            {beat ? <span title={stamp(runtime?.lastHeartbeat) ?? undefined}>{beat}</span> : <Unreported />}
          </Pair>
          {local ? (
            <AgentProxyField backend={ui.ctx.backend} agentId={m.agentId!} className="nx-pf-proxy" onChanged={onChanged} />
          ) : null}
        </section>
        <section>
          <Heading>Identity</Heading>
          <Pair label="Support details">
            {m.agentId ? (
              <LinkButton
                onClick={() => {
                  const details = formatSupportDetails([
                    ["Agent ID", m.agentId],
                    ["Session ID", m.sessionId],
                  ]);
                  if (details) void navigator.clipboard?.writeText?.(details);
                }}
              >
                Copy details
              </LinkButton>
            ) : <Unreported />}
          </Pair>
          <Pair label="Origin">{originLabel(m)}</Pair>
          <Pair label="Tier">{m.tier || <Unreported />}</Pair>
          <Pair label="Auto-reply"><Unreported>Not available yet</Unreported></Pair>
        </section>
      </div>
      <Heading extra={<LinkButton onClick={onManageProjects}>Manage</LinkButton>}>Projects</Heading>
      {projects}
      {rules}
      {switching && local ? (
        <AccountDialog
          ui={ui}
          member={m}
          harness={harnessKind(m.agent)}
          accounts={accounts}
          onChanged={onChanged}
          onClose={() => setSwitching(false)}
        />
      ) : null}
    </div>
  );
}
