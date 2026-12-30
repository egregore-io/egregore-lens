// Agents directory, Harnesses and Harness status (agents, harnesses,
// harness-status). Real roster, runtimes and per-harness control support.
import { ArrowUpRight, Plus } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { AgentsPageDeco } from "../AgentsPageDeco";
import { HarnessPageDeco } from "../HarnessPageDeco";
import type { HarnessSectionId } from "../harnessPageModel";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { harnessKind, harnessLabel, agentMembers } from "../model";
import { HARNESS_DESCRIPTORS, harnessControlSupport, type HarnessDescriptor } from "../harnesses";
import { GatewayOfflineMark } from "./StatusBanner";
import { HarnessMark } from "./HarnessMark";
import { DetailPage, KeyValueRow, PageHeader, Panel, SegmentedTabs } from "./kit";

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
  return <AgentsPageDeco ui={ui} />;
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

export function HarnessStatusView({
  ui,
  harness,
  initialSection,
}: {
  ui: NexusUi;
  harness: string;
  initialSection?: HarnessSectionId;
}) {
  const descriptor =
    HARNESS_DESCRIPTORS.find((item) => item.id === harnessKind(harness)) ??
    (HARNESS_DESCRIPTORS[0] as HarnessDescriptor);
  return (
    <HarnessPageDeco
      ui={ui}
      harness={descriptor.id}
      initialSection={initialSection}
    />
  );
}
