// Activity: questions waiting on you, files this session touched, process
// memory and its limits, restarts, and the agent's retained sessions.
import { useMemo, useState, useSyncExternalStore, useEffect } from "react";
import { Activity, CircleHelp, FileText, History } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { humanErrorMessage } from "@/lib/humanErrors";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";
import type { ExactAgentIdentity } from "../../exactAgentSideChat";
import type { LaneHookRequest } from "../../hookRequestTypes";
import { formatRelativeSeen } from "../../linksApi";
import { latestArtifactsFromStream } from "../../liveArtifacts";
import { resolveEffectiveMemoryLimits, useAgentMemorySettings } from "../../memorySettingsApi";
import { harnessKind, isRemoteMember, type NexusMember } from "../../model";
import type { NexusUi } from "../../runtime";
import type { NexusSnapshot } from "../../store";
import { memberBinding } from "../AgentActionsMenu";
import { bytesLabel, readingFor, restartText, restartWhen, useAdminMemory } from "../AdminMemory";
import { MemoryLimitFields, gbLabel, useMemoryLimitForm } from "../AgentMemoryPage";
import { openEarlierSession, useEarlierSessions } from "./EarlierSession";
import { ChoiceRow, Heading, LinkButton, Note, ProfileDialog, Row, Unreported } from "./ProfileParts";
import { stamp } from "./profileSession";

const NO_SUB = () => () => {};
const NO_REQUESTS: readonly LaneHookRequest[] = [];

function useLaneRequests(ui: NexusUi, snapshot: NexusSnapshot, m: NexusMember) {
  const gatewayUrl = snapshot.status?.connected && !snapshot.gatewayOffline ? snapshot.status.gatewayUrl : null;
  const lane = useMemo<ExactAgentIdentity | null>(
    () => (gatewayUrl && m.agentId && m.sessionId ? { gatewayUrl, agentId: m.agentId, sessionId: m.sessionId } : null),
    [gatewayUrl, m.agentId, m.sessionId],
  );
  const store = ui.hookRequests;
  useEffect(() => (lane && store?.watchLane ? store.watchLane(lane) : undefined), [lane, store]);
  const read = () => (lane && store?.forLane ? store.forLane(lane) : NO_REQUESTS);
  return useSyncExternalStore(store?.subscribe ?? NO_SUB, read, () => NO_REQUESTS).filter((r) => r.state === "pending");
}

function Question({ ui, member, request }: { ui: NexusUi; member: NexusMember; request: LaneHookRequest }) {
  const [error, setError] = useState<string | null>(null);
  const permission = request.method === "session/request_permission";
  return (
    <div className="nx-pf-question" data-testid={`nexus-profile-question-${request.requestId}`}>
      <Row
        icon={<CircleHelp size={17} />}
        title={permission ? request.toolCall.title : request.message}
        detail={`${permission ? "Permission" : "Question"} · ${formatRelativeSeen(request.createdAtMs, Date.now(), "words") ?? ""}`}
        end={
          permission ? undefined : (
            // The form itself lives in the conversation, next to what led to it.
            <Button variant="outline" size="sm" onClick={() => ui.openAgentSession(member.name, memberBinding(member))}>
              Answer
            </Button>
          )
        }
      />
      {permission ? (
        <div className="nx-pf-decision">
          {request.options.map((o) => (
            <Button
              key={o.optionId}
              variant="outline"
              size="sm"
              disabled={request.submitting}
              onClick={() => {
                setError(null);
                ui.hookRequests
                  .reply(request, { outcome: { outcome: "selected", optionId: o.optionId } })
                  .catch((cause: unknown) => setError(humanErrorMessage(cause, "Your answer was not delivered. Try again.")));
              }}
            >
              {o.name}
            </Button>
          ))}
        </div>
      ) : null}
      {error ? <Note alert>{error}</Note> : null}
    </div>
  );
}

export function MemoryLimitsDialog({
  ui,
  snapshot,
  member,
  memory,
  onClose,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  member: NexusMember;
  memory: ReturnType<typeof useAgentMemorySettings>;
  onClose: () => void;
}) {
  const form = useMemoryLimitForm(ui, snapshot, memory, member);
  return (
    <ProfileDialog
      title="Memory limits"
      onClose={onClose}
      testId="nexus-profile-limits"
      note={<>Process memory for {member.name}. New limits apply at the next restart.</>}
      footer={
        <>
          <Button variant="outline" disabled={form.saving} onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={form.disabled} onClick={() => void form.save().then((saved) => saved && onClose())}>
            {form.saving ? "Saving…" : "Save limits"}
          </Button>
        </>
      }
    >
      <div className="nx-pf-form">
        <MemoryLimitFields form={form} name={member.name} />
      </div>
    </ProfileDialog>
  );
}

export function PreviousSessionsDialog({ ui, snapshot, member, onClose }: {
  ui: NexusUi; snapshot: NexusSnapshot; member: NexusMember; onClose: () => void;
}) {
  const { sessions, gatewayUrl, failed, retry } = useEarlierSessions(ui, snapshot, member);
  return (
    <ProfileDialog title="Previous sessions" onClose={onClose} testId="nexus-profile-sessions"
      note="Opening one shows its conversation, read-only. The current session keeps running.">
      {failed ? (
        <Note alert>
          Earlier sessions could not be read. <LinkButton onClick={retry}>Try again</LinkButton>
        </Note>
      ) : !sessions ? <Note>{isRemoteMember(member) ? "Earlier sessions are listed on the agent’s own machine." : snapshot.gatewayOffline ? "Unknown while offline." : "Reading…"}</Note>
        : sessions.length ? null : <Note>No earlier sessions were found.</Note>}
      {sessions?.length ? <div className="lens-dialog-rows">{sessions.map((s) => (
        <ChoiceRow
          key={s.runtimeId}
          icon={<History size={16} />}
          title={s.startedAt ? `Started ${stamp(s.startedAt)}` : "Earlier session"}
          detail={[s.stoppedAt ? `Ended ${stamp(s.stoppedAt)}` : null, s.model].filter(Boolean).join(" · ")}
          onClick={() => {
            onClose();
            openEarlierSession(ui, gatewayUrl, member, s);
          }}
        />
      ))}</div> : null}
    </ProfileDialog>
  );
}

export function ActivityTab({ ui, snapshot, member: m }: { ui: NexusUi; snapshot: NexusSnapshot; member: NexusMember }) {
  const [dialog, setDialog] = useState<"limits" | "sessions" | null>(null);
  const remote = isRemoteMember(m);
  const requests = useLaneRequests(ui, snapshot, m);
  const lane = typeof ui.sessionLaneKey === "function" && m.agentId && m.sessionId ? ui.sessionLaneKey(m.name, memberBinding(m)) : null;
  const stream = ui.sessionStream;
  const connected = snapshot.status?.connected === true && !snapshot.gatewayOffline;
  // The live stream runs only while something observes the session. Without
  // this, files showed only when the conversation was open beside the profile.
  useEffect(() => {
    const authority = memberBinding(m);
    if (!lane || !connected || !authority || typeof ui.retainSessionObserver !== "function") return;
    const release = ui.retainSessionObserver(m.name, authority.sessionId, authority);
    ui.bootstrapSession?.(m.name, authority.sessionId, true, authority).catch(() => undefined);
    return release;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the lane names this exact session
  }, [ui, lane, connected]);
  const readLane = () => (lane && stream?.getSnapshot ? stream.getSnapshot(lane) : null);
  const laneSnapshot = useSyncExternalStore(stream?.subscribe ?? NO_SUB, readLane, readLane);
  const artifacts = useMemo(
    () =>
      laneSnapshot
        ? latestArtifactsFromStream([...laneSnapshot.rows.values()], (path) => {
            requestPaneActivation(FILES_SURFACE_ID);
            requestExplorerFileOpen(path);
          })
        : [],
    [laneSnapshot],
  );
  const usage = useAdminMemory(ui, m.agentId ?? null, !remote && Boolean(m.agentId));
  const reading = readingFor(usage, m.agentId);
  const memory = useAgentMemorySettings(ui, snapshot, !remote);
  const limits = memory.settings ? resolveEffectiveMemoryLimits(memory.settings, harnessKind(m.agent), m.agentId ?? null) : null;
  const own = m.agentId ? memory.settings?.agents[m.agentId] : undefined;
  const custom = Boolean(own?.memoryHigh?.trim() || own?.memoryMax?.trim());
  const restarts = usage?.restarts.filter((r) => r.agentId === m.agentId) ?? [];
  const inUse = bytesLabel(reading?.currentBytes);
  const peak = bytesLabel(reading?.peakBytes);
  return (
    <div data-testid="nexus-profile-activity">
      <Heading>Pending questions</Heading>
      {requests.length ? requests.map((r) => <Question key={r.requestId} ui={ui} member={m} request={r} />)
        : <Note>{snapshot.gatewayOffline ? "Unknown while offline." : "Nothing is waiting on you."}</Note>}
      <Heading>Recent artifacts</Heading>
      {artifacts.map((a) => {
        const open = a.actions.open ?? a.actions.view ?? a.actions.diff;
        return (
          <Row
            key={a.id}
            icon={<FileText size={16} />}
            title={a.name}
            detail={a.createdAt ? formatRelativeSeen(a.createdAt, Date.now(), "words") : undefined}
            end={open ? "Open" : undefined}
            onClick={open ? () => void open() : undefined}
          />
        );
      })}
      {artifacts.length ? null : <Note>No files from the latest turn. Older artifacts are not available yet.</Note>}
      <Heading extra={<LinkButton onClick={() => setDialog("sessions")}>Previous sessions</LinkButton>}>Sessions</Heading>
      <Row
        title="Process memory"
        testId="nexus-profile-memory"
        detail={
          <>
            <span>{remote ? "Reported on its own machine" : inUse ? `${inUse} in use${peak ? ` · Peak today ${peak}` : ""}` : "No memory reading yet"}</span>
            {remote ? null : (
              <span>
                {limits
                  ? `${custom ? "Custom" : "Workspace defaults"} · Slow down at ${gbLabel(limits.memoryHigh) ?? "no limit"} · Stop at ${gbLabel(limits.memoryMax) ?? "no limit"}`
                  : memory.loading ? "Reading limits…" : "Limits are not available from this Gateway"}
              </span>
            )}
          </>
        }
        end={
          remote ? undefined : (
            <Button variant="outline" size="sm" aria-haspopup="dialog" disabled={!memory.settings || Boolean(snapshot.gatewayOffline)} onClick={() => setDialog("limits")}>
              Limits
            </Button>
          )
        }
      />
      <Heading>Restart history</Heading>
      {restarts.map((r) => (
        <Row key={`${r.at}:${r.reason}`} icon={<Activity size={16} />} title={restartText(r)} detail={restartWhen(r.at)} />
      ))}
      {restarts.length ? null : usage ? <Note>No recent restarts.</Note> : <Note><Unreported>Restart history is not available yet.</Unreported></Note>}
      {dialog === "limits" ? (
        <MemoryLimitsDialog ui={ui} snapshot={snapshot} member={m} memory={memory} onClose={() => setDialog(null)} />
      ) : dialog === "sessions" ? (
        <PreviousSessionsDialog ui={ui} snapshot={snapshot} member={m} onClose={() => setDialog(null)} />
      ) : null}
    </div>
  );
}
