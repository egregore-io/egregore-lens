// Agents directory, Harnesses and Harness status (agents, harnesses,
// harness-status). Real roster, runtimes and per-harness control support.
import { ArrowLeft, ArrowUpRight, Plus } from "lucide-react";
import { useQuietLayout } from "@/lib/lensTheme";
import { Button } from "@/ui/design/primitives/controls";
import { AgentsPageDeco } from "../AgentsPageDeco";
import { HarnessPageDeco } from "../HarnessPageDeco";
import type { HarnessSectionId } from "../harnessPageModel";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import {
  harnessKind,
  harnessLabel,
  isLivePresence,
  presenceBucket,
  agentMembers,
} from "../model";
import {
  HARNESS_DESCRIPTORS,
  harnessControlSupport,
  type HarnessControlSupportEntry,
  type HarnessDescriptor,
} from "../harnesses";
import { classifyRuntimeTransport } from "../sessionRuntimeMode";
import { findExactRuntimeForMember } from "./CompactingStrip";
import { AgentsGrid } from "./AgentsGrid";
import { GatewayOfflineMark } from "./StatusBanner";
import { HarnessMark } from "./HarnessMark";
import { Avatar, memberProject, openProfile } from "./NexusDirectory";
import {
  DetailPage,
  KeyValueRow,
  ListRow,
  PageHeader,
  Panel,
  SegmentedTabs,
  StatePanel,
  StatusPill,
  agentStatus,
} from "./kit";

type View = "agents" | "harnesses";
const TABS = [
  { id: "agents", label: "Agents" },
  { id: "harnesses", label: "Harnesses" },
] as const;

function DirectoryTabs({ ui, view }: { ui: NexusUi; view: View }) {
  return (
    <SegmentedTabs<View>
      ariaLabel="Agent directory"
      items={TABS}
      value={view}
      onChange={(next) =>
        ui.ctx.nav.openSurface("nexus", { view: next }, { title: "Nexus" })
      }
    />
  );
}

function NewAgentButton({ ui, disabled }: { ui: NexusUi; disabled: boolean }) {
  return (
    <Button
      variant="primary"
      disabled={disabled}
      onClick={() =>
        ui.ctx.nav.openSurface("nexus", { view: "new-agent" }, { title: "Nexus" })
      }
    >
      <Plus size={15} aria-hidden="true" />
      New agent
    </Button>
  );
}

export function AgentsView({ ui }: { ui: NexusUi }) {
  const deco = useQuietLayout();
  if (deco) {
    return <AgentsPageDeco ui={ui} />;
  }
  return <ClassicAgentsView ui={ui} />;
}

function ClassicAgentsView({ ui }: { ui: NexusUi }) {
  const snapshot = useNexusSnapshot(ui.store);
  const offline = Boolean(snapshot.gatewayOffline);
  const members = agentMembers(snapshot.members, snapshot.runtimes);
  // sign-in required is its own count, never folded into offline.
  const counts = { working: 0, idle: 0, sign_in: 0, offline: 0 };
  for (const member of members) counts[presenceBucket(member.presence)] += 1;
  return (
    <DetailPage data-testid="nexus-agents">
      {offline && <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />}
      <PageHeader
        eyebrow="Workspace"
        title="Agents"
        subtitle={
          offline
            ? "Showing saved agents."
            : [
                `${counts.working} working`,
                `${counts.idle} idle`,
                ...(counts.sign_in > 0 ? [`${counts.sign_in} sign-in required`] : []),
                `${counts.offline} offline`,
              ].join(" · ")
        }
        actions={
          <NewAgentButton ui={ui} disabled={offline} />
        }
      />
      <DirectoryTabs ui={ui} view="agents" />
      <AgentsGrid ui={ui} />
    </DetailPage>
  );
}

/** The capability line each harness card leads with. */
const HARNESS_SUMMARY: Readonly<Record<string, string>> = {
  codex: "Model switching and compact controls",
  claude: "Native terminal and background sessions",
  opencode: "Session-dependent model switching",
  hermes: "Model controls depend on session support",
};

function interfaceLabel(descriptor: HarnessDescriptor): string {
  const controls = harnessControlSupport(descriptor.id);
  if (!controls) return "Not reported";
  return controls.modelSwitch.headed && controls.modelSwitch.headless
    ? "Headed & headless"
    : controls.modelSwitch.headed
      ? "Headed"
      : "Headless";
}

export function HarnessesView({ ui }: { ui: NexusUi }) {
  const snapshot = useNexusSnapshot(ui.store);
  const offline = Boolean(snapshot.gatewayOffline);
  const members = agentMembers(snapshot.members, snapshot.runtimes);
  return (
    <DetailPage data-testid="nexus-harnesses">
      {offline && <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />}
      <PageHeader
        title="Harnesses"
        subtitle="Choose the software that runs each agent."
        actions={
          <NewAgentButton ui={ui} disabled={offline} />
        }
      />
      <DirectoryTabs ui={ui} view="harnesses" />
      <div className="nx-grid2">
        {HARNESS_DESCRIPTORS.map((descriptor) => {
          const agents = members.filter(
            (member) => harnessKind(member.agent) === descriptor.id,
          ).length;
          return (
            <Panel
              key={descriptor.id}
              data-nxh={descriptor.id}
              title={
                <>
                  <HarnessMark harness={descriptor.id} size={21} />
                  {harnessLabel(descriptor.id)}
                </>
              }
            >
              {HARNESS_SUMMARY[descriptor.id] ? (
                <p className="nx-panel-note">{HARNESS_SUMMARY[descriptor.id]}</p>
              ) : null}
              <KeyValueRow label="Agents">{offline ? "—" : agents}</KeyValueRow>
              <KeyValueRow label="Interface">{interfaceLabel(descriptor)}</KeyValueRow>
              <Button
                variant="outline"
                onClick={() =>
                  ui.ctx.nav.openSurface(
                    "nexus",
                    { view: "harness-status", harness: descriptor.id },
                    { title: "Nexus" },
                  )
                }
              >
                <ArrowUpRight size={15} aria-hidden="true" />
                View status
              </Button>
            </Panel>
          );
        })}
      </div>
    </DetailPage>
  );
}

function Support({ entry }: { entry: HarnessControlSupportEntry }) {
  if (entry.level === "supported")
    return (
      <StatusPill tone="good" title={entry.detail}>
        Ready
      </StatusPill>
    );
  return (
    <span title={entry.detail}>
      {entry.level === "session_advertised" ? "When offered by session" : "Not available"}
    </span>
  );
}

const MODES = [
  {
    id: "headed" as const,
    title: "Headed PTY",
    note: "Uses the controls in the visible terminal.",
  },
  {
    id: "headless" as const,
    title: "Headless",
    note: "Runs in the background without opening a terminal.",
  },
];

export function HarnessStatusView({
  ui,
  harness,
  initialSection,
}: {
  ui: NexusUi;
  harness: string;
  initialSection?: HarnessSectionId;
}) {
  const deco = useQuietLayout();
  const descriptor =
    HARNESS_DESCRIPTORS.find((item) => item.id === harnessKind(harness)) ??
    (HARNESS_DESCRIPTORS[0] as HarnessDescriptor);
  if (deco) {
    return (
      <HarnessPageDeco
        ui={ui}
        harness={descriptor.id}
        initialSection={initialSection}
      />
    );
  }
  return <ClassicHarnessStatusView ui={ui} descriptor={descriptor} />;
}

function ClassicHarnessStatusView({
  ui,
  descriptor,
}: {
  ui: NexusUi;
  descriptor: HarnessDescriptor;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const offline = Boolean(snapshot.gatewayOffline);
  const controls = harnessControlSupport(descriptor.id);
  const running = agentMembers(snapshot.members, snapshot.runtimes).filter(
    (member) =>
      harnessKind(member.agent) === descriptor.id && isLivePresence(member.presence),
  );
  return (
    <DetailPage data-testid="nexus-harness-status">
      {offline && <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />}
      <PageHeader
        leading={<HarnessMark harness={descriptor.id} size={21} />}
        title={harnessLabel(descriptor.id)}
        subtitle="Harness status · Local"
        actions={
          <Button
            variant="outline"
            onClick={() =>
              ui.ctx.nav.openSurface("nexus", { view: "harnesses" }, { title: "Nexus" })
            }
          >
            <ArrowLeft size={15} aria-hidden="true" />
            All harnesses
          </Button>
        }
      />
      <div className="nx-grid2" data-testid="nexus-harness-controls">
        {MODES.map((mode) => (
          <Panel key={mode.id} title={mode.title} data-testid={`nexus-harness-mode-${mode.id}`}>
            {controls ? (
              <>
                <KeyValueRow
                  label="Model switch"
                  testId={`nexus-harness-control-model-${mode.id}`}
                  data-support={controls.modelSwitch[mode.id].level}
                >
                  <Support entry={controls.modelSwitch[mode.id]} />
                </KeyValueRow>
                <KeyValueRow
                  label="Compact"
                  testId={`nexus-harness-control-compact-${mode.id}`}
                  data-support={controls.compact[mode.id].level}
                >
                  <Support entry={controls.compact[mode.id]} />
                </KeyValueRow>
              </>
            ) : (
              <KeyValueRow label="Controls">Not reported</KeyValueRow>
            )}
            <p className="nx-panel-note">{mode.note}</p>
          </Panel>
        ))}
      </div>
      <Panel title="Running agents">
        {offline ? (
          <StatePanel tone="offline" title="Nexus is offline" body="Reconnect to see running agents." />
        ) : running.length ? (
          running.map((member) => {
            const runtime = findExactRuntimeForMember(snapshot.runtimes, member);
            const mode = classifyRuntimeTransport(runtime?.transport);
            const status = agentStatus(member.presence);
            return (
              <ListRow
                key={`${member.agentId ?? "agent"}:${member.sessionId}`}
                onClick={() => openProfile(ui, member)}
                leading={<Avatar m={member} snapshot={snapshot} />}
                title={member.name}
                subtitle={[
                  mode === "headed" ? "Headed" : mode === "headless" ? "Headless" : null,
                  memberProject(member),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                trailing={<StatusPill tone={status.tone}>{status.label}</StatusPill>}
              />
            );
          })
        ) : (
          <StatePanel
            title="No agents running"
            body={`No ${harnessLabel(descriptor.id)} agent is online right now.`}
          />
        )}
      </Panel>
    </DetailPage>
  );
}
