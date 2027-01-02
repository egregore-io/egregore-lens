// agent cards: identity, role, status, current work, activity history
// (42 hourly bars from the Gateway), harness and project. The whole card opens the profile.
import { useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { ArrowUpRight, LogIn, Mail } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import {
  harnessLabel,
  isLivePresence,
  isSignInRequiredPresence,
  isUnreachablePresence,
  memberShortName,
  remoteMachineUnreachableLabel,
  SIGN_IN_REQUIRED_LABEL,
  remoteNodeOf,
  agentMembers,
} from "../model";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import { RemoteMachineMark } from "../shared";
import { Identicon } from "../identicon";
import { avatarForMember } from "../store";
import { countWaitingMessagesDuringCompaction } from "../sessionStreamStore";
import {
  compactingTooltip,
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
  waitingMessagesTooltip,
} from "./CompactingStrip";
import { memberProject, openProfile } from "./NexusDirectory";
import { HarnessMark } from "./HarnessMark";
import { AgentActivity } from "./AgentActivityBars";
import { SearchField, StatePanel, StatusPill, agentStatus } from "./kit";
import { SignInRequiredMark } from "./SignInRequiredMark";
import { AgentChatBeside } from "../agentChatBeside";
import { openAgentHealthLane } from "../agentHealth";
import { agentKeyForMember } from "../agentsPageCommands";
import { openMachineInSettingsCommand } from "../nexusSettingsCommands";
import { signInHostFromUi } from "../accountSignIn";
import { AccountSignInDialog, type SignInTarget } from "./AccountSignIn";

const NOOP_SUBSCRIBE = () => () => {};

export function AgentsGrid({ ui }: { ui: NexusUi }) {
  const openBeside = useContext(AgentChatBeside);
  const snapshot = useNexusSnapshot(ui.store);
  const offline = Boolean(snapshot.gatewayOffline);
  const jobRoles = useJobRoles();
  const compactionSubscribe = ui.sessionStream?.subscribeCompactionState;
  const getCompactionRevision = ui.sessionStream?.getCompactionLiveRevision;
  const streamSubscribe = ui.sessionStream?.subscribe ?? NOOP_SUBSCRIBE;
  const streamVersionRef = useRef(0);
  useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) =>
        compactionSubscribe
          ? compactionSubscribe(onStoreChange)
          : streamSubscribe(() => {
              streamVersionRef.current += 1;
              onStoreChange();
            }),
      [compactionSubscribe, streamSubscribe],
    ),
    () =>
      getCompactionRevision
        ? getCompactionRevision()
        : streamVersionRef.current,
    () => 0,
  );
  const [query, setQuery] = useState("");
  const [signInTarget, setSignInTarget] = useState<SignInTarget | null>(null);
  const signInHost = useMemo(() => signInHostFromUi(ui), [ui]);
  const search = query.trim().toLowerCase();
  const members = agentMembers(snapshot.members, snapshot.runtimes);
  const matching = search ? members.filter((member) =>
    [member.name, member.agent, harnessLabel(member.agent ?? ""), resolveJobRole(jobRoles, member.jobRole)?.label]
      .some((value) => value?.toLowerCase().includes(search)),
  ) : members;
  return (
    <>
      <SearchField
        label="Search agents, roles or harnesses"
        placeholder="Search agents, roles or harnesses"
        value={query}
        onChange={setQuery}
      />
      {search && !matching.length && <StatePanel title="No matching agents." />}
      {!search && !members.length && (
        snapshot.loading ? (
          <StatePanel tone="loading" shape="cards" title="Loading agents…" />
        ) : (
          <StatePanel
            tone={offline ? "offline" : "empty"}
            title={offline ? "Nexus is offline" : "No agents yet"}
            body={offline ? "Reconnect to see your agents." : "Launch an agent to see it here."}
          />
        )
      )}
      <div className="nx-agents-grid">
      {matching.map((member) => {
        const exactRuntime = findExactRuntimeForMember(snapshot.runtimes, member);
        const compactionLive = isRuntimeCompactionLive({
          gatewayOffline: offline,
          connected: snapshot.status?.connected !== false,
          memberPresence: member.presence,
          runtime: exactRuntime,
        });
        const remoteNode = remoteNodeOf(member);
        const laneKey =
          compactionLive &&
          ui.sessionStream &&
          typeof ui.sessionLaneKey === "function"
            ? ui.sessionLaneKey(
                member.name,
                member.agentId && member.sessionId
                  ? {
                      agentId: member.agentId,
                      sessionId: member.sessionId,
                      ...(remoteNode ? { node: remoteNode } : {}),
                    }
                  : undefined,
              )
            : null;
        const laneStream = laneKey ? ui.sessionStream.getSnapshot(laneKey) : null;
        const activeCompaction = compactionLive
          ? (laneStream?.compaction.active ?? null)
          : null;
        const waitingCount =
          laneKey && laneStream && activeCompaction
            ? countWaitingMessagesDuringCompaction(laneStream, (id) =>
                ui.sessionStream.isQueueCommandDismissed(laneKey, id),
              )
            : 0;
        const resolvedJobRole = resolveJobRole(jobRoles, member.jobRole);
        const status = agentStatus(member.presence, offline);
        // a sign-in-required card opens the agent's lane, where its
        // sign-in alert and terminal are (the Needs-you action), not the profile.
        const signIn = !offline && isSignInRequiredPresence(member.presence);
        const remoteUnreachable = Boolean(
          !offline && remoteNode && isUnreachablePresence(member.presence),
        );
        const canOpen = Boolean(member.agentId && snapshot.status?.gatewayUrl && !offline);
        const work = offline
          ? null
          : signIn
            ? "Open its terminal to sign in"
          : remoteUnreachable
            ? null
          : !isLivePresence(member.presence)
            ? member.currentWork?.trim() || "Offline"
            : member.currentWork?.trim() || (member.presence === "busy" ? "Working" : "Available");
        const project = memberProject(member);
        // A local signed-out agent also offers Sign in (its harness's own
        // login). The card can't nest a button, so it acts as one instead.
        const offerSignIn = Boolean(signInHost) && signIn && canOpen && !remoteNode && Boolean(member.agentId);
        const hasNestedButton = offerSignIn || remoteUnreachable;
        const Card = canOpen && !hasNestedButton ? "button" : "div";
        const open = () => {
          if (openBeside) return openBeside(agentKeyForMember(member));
          if (signIn && openAgentHealthLane(ui, member)) return;
          openProfile(ui, member);
        };
        return (
          <Card
            {...(canOpen
              ? {
                  ...(hasNestedButton
                    ? {
                        role: "button",
                        tabIndex: 0,
                        onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
                          if (event.target !== event.currentTarget) return;
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            open();
                          }
                        },
                      }
                    : { type: "button" as const }),
                  "aria-label": signIn
                    ? `${member.name}, ${SIGN_IN_REQUIRED_LABEL}. Open its lane to sign in`
                    : `View profile for ${member.name}`,
                  onClick: open,
                }
              : {})}
            className="nx-agent-card"
            data-sign-in={signIn ? "true" : undefined}
            key={`${remoteNode ? `remote:${remoteNode}:` : ""}${member.agentId ?? "agent"}:${member.sessionId}`}
          >
            <div className="nx-agent-head">
              <span className="nx-agent-av nx-remote-av-wrap">
                <Identicon
                  name={avatarForMember(member, snapshot.avatars).seed}
                />
                <RemoteMachineMark node={remoteNode} />
              </span>
              <span className="nx-agent-card-ident">
                <b title={member.name}>{remoteNode ? `${memberShortName(member)}@${remoteNode}` : member.name}</b>
                {resolvedJobRole ? (
                  <span
                    className="nx-agent-role"
                    data-testid={`nexus-agent-card-job-role-${member.name}`}
                  >
                    {resolvedJobRole.label}
                  </span>
                ) : null}
              </span>
              {activeCompaction ? (
                <StatusPill
                  tone="warning"
                  className="nx-agent-card-compacting"
                  data-testid="nexus-agent-card-compacting"
                  title={compactingTooltip(activeCompaction.trigger)}
                >
                  <span
                    className="nx-compact-spin nx-agent-card-compact-spin"
                    aria-hidden="true"
                  />
                  <span>Compacting</span>
                  {waitingCount > 0 ? (
                    <span
                      className="nx-compact-wait nx-agent-card-compact-wait"
                      data-testid="nexus-agent-card-compacting-waiting"
                      title={waitingMessagesTooltip(waitingCount)}
                    >
                      <Mail className="nx-compact-wait-icon" aria-hidden="true" />
                      <span>{waitingCount}</span>
                    </span>
                  ) : null}
                </StatusPill>
              ) : remoteUnreachable && remoteNode ? (
                <button
                  type="button"
                  className="nx-machine-link"
                  data-testid={`nexus-agent-card-unreachable-${member.name}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    openMachineInSettingsCommand(ui, remoteNode);
                  }}
                  onKeyDown={(event) => event.stopPropagation()}
                >
                  {remoteMachineUnreachableLabel(remoteNode)}
                </button>
              ) : (
                <StatusPill
                  tone={status.tone}
                  data-testid={
                    isUnreachablePresence(member.presence) && !offline
                      ? `nexus-agent-card-unreachable-${member.name}`
                      : signIn
                        ? `nexus-agent-card-sign-in-${member.name}`
                        : undefined
                  }
                >
                  {signIn ? <SignInRequiredMark /> : null}
                  {status.label}
                </StatusPill>
              )}
            </div>
            {work ? (
              <div className="nx-agent-work">
                {work}
                {offerSignIn ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="nx-agent-signin"
                    onClick={(event) => {
                      event.stopPropagation();
                      setSignInTarget({ harness: member.agent ?? undefined, agentId: member.agentId ?? undefined });
                    }}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    <LogIn size={13} aria-hidden="true" />
                    Sign in
                  </Button>
                ) : null}
              </div>
            ) : null}
            <AgentActivity
              ui={ui}
              agentId={remoteNode ? null : member.agentId}
              className="nx-agent-spark"
              testId={`nexus-agent-card-activity-${member.name}`}
              fallback={
                <div
                  className="nx-agent-spark"
                  data-testid={`nexus-agent-card-activity-${member.name}`}
                >
                  Activity history is not available yet
                </div>
              }
            />
            <div className="nx-agent-foot">
              <HarnessMark harness={member.agent} size={21} />
              {project ? <span className="nx-agent-project">{project}</span> : null}
              {canOpen ? <ArrowUpRight size={15} aria-hidden="true" /> : null}
            </div>
          </Card>
        );
      })}
      </div>
      {signInTarget && signInHost ? (
        <AccountSignInDialog host={signInHost} target={signInTarget} onClose={() => setSignInTarget(null)} />
      ) : null}
    </>
  );
}
