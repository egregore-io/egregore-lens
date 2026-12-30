import "./nexusAccess.css";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Activity } from "lucide-react";
import { Button, Input, Select } from "@/ui/design/primitives/controls";
import { FormField } from "@/ui/design/patterns/forms";
import { NumberField, OneOf, RowButton, RowGroup, SaveLine, SettingLine, StateWord, useSettingsLook } from "@/ui/design/patterns/settingRows";
import { VoiceSettings } from "./VoiceSettings";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import {
  harnessKind,
  isLivePresence,
  isRemoteMember,
  remoteNodeOf,
  visibleMembers,
  type NexusMember,
} from "../model";
import {
  agentLifecycleTargetKey,
  exactRuntimeForAgentLifecycle,
  formatAgentLifecycleStatus,
  resolveAgentLifecycleAvailability,
  type AgentLifecycleOperation,
} from "../agentLifecycle";
import {
  captureMemoryAuthority,
  DEFAULT_AGENT_MEMORY_HIGH,
  DEFAULT_AGENT_MEMORY_MAX,
  DEFAULT_AGY_GOGC,
  DEFAULT_AGY_GOMEMLIMIT,
  fromGbField,
  parseGoMemoryLimit,
  resolveEffectiveMemoryLimits,
  sameMemoryAuthority,
  useAgentMemorySettings,
  toGbField,
  validateMemoryLimitPair,
  type AgentMemoryAuthority,
} from "../memorySettingsApi";
import { HarnessMark } from "../shared";
import { RestartAgentDialog } from "./DetailPages";
import { gbLabel } from "./AgentMemoryPage";
import { MemoryBars, bytesLabel, readingFor, useAdminMemory } from "./AdminMemory";
import { Avatar, openAgentPage } from "./NexusDirectory";
import { DevicesRemoteAccessView } from "./DevicesRemoteAccessView";
import { GatewayOfflineMark } from "./StatusBanner";
import { GatewaySettings } from "./GatewaySettings";
import {
  DetailPage,
  ListRow,
  PageHeader,
  Panel,
  SegmentedTabs,
  StatePanel,
  StatusPill,
  agentStatus,
} from "./kit";

export type NexusSettingsSection = "memory" | "devices" | "gateway" | "voice";

const SECTIONS: readonly {
  id: NexusSettingsSection;
  label: string;
  tab: string;
  subtitle: string;
}[] = [
  {
    id: "memory",
    label: "Memory & restarts",
    tab: "Memory & restarts",
    subtitle: "Tune how agents share memory on this machine.",
  },
  {
    id: "devices",
    label: "Devices & remote access",
    tab: "Devices",
    subtitle: "Pair phones and reach this machine from anywhere.",
  },
  {
    id: "gateway",
    label: "Gateway",
    tab: "Gateway",
    subtitle: "The Nexus connection Lens uses on this machine.",
  },
  { id: "voice", label: "Voice", tab: "Voice", subtitle: "Dictation and read-aloud." },
];

const EMPTY_LIFECYCLE_OPS: ReadonlyMap<string, AgentLifecycleOperation> =
  new Map();
const NOOP_LIFECYCLE_SUB = () => () => {};

type PendingRestart = {
  agentId: string | null;
  sessionId: string | null;
  authority: AgentMemoryAuthority;
};

/** A settings route: a known section, or "unavailable" for one this build does not have. */
export type NexusSettingsRoute = NexusSettingsSection | "unavailable";

export function normalizeNexusSettingsSection(raw: unknown): NexusSettingsRoute {
  // Only a missing section lands on the default; an unknown one never silently
  // opens a different section.
  if (raw === undefined || raw === null || raw === "") return "memory";
  if (raw === "voice") return raw;
  if (raw === "memory" || raw === "devices" || raw === "gateway") return raw;
  return "unavailable";
}

export function NexusSettingsView({
  hosted = false,
  ui,
  section,
  voiceModel,
  onSection,
  onBack,
  onSetGateway,
}: {
  ui: NexusUi;
  hosted?: boolean;
  section: NexusSettingsRoute;
  voiceModel?: string;
  onSection: (next: NexusSettingsSection) => void;
  onBack: () => void;
  onSetGateway: (url: string | null) => Promise<void>;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const lifecycleOps = useSyncExternalStore(
    ui.subscribeAgentLifecycle ?? NOOP_LIFECYCLE_SUB,
    ui.getAgentLifecycleSnapshot ?? (() => EMPTY_LIFECYCLE_OPS),
    () => EMPTY_LIFECYCLE_OPS,
  );
  const mem = useAgentMemorySettings(ui, snapshot, section === "memory");
  const [restartTarget, setRestartTarget] = useState<PendingRestart | null>(null);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [globalHigh, setGlobalHigh] = useState(DEFAULT_AGENT_MEMORY_HIGH);
  const [globalMax, setGlobalMax] = useState(DEFAULT_AGENT_MEMORY_MAX);
  const [globalNotice, setGlobalNotice] = useState<string | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [agyCap, setAgyCap] = useState(DEFAULT_AGY_GOMEMLIMIT);
  const [agyGogc, setAgyGogc] = useState<"50" | "100">(DEFAULT_AGY_GOGC);
  const [agyNotice, setAgyNotice] = useState<string | null>(null);
  const [agyError, setAgyError] = useState<string | null>(null);
  const [draftAuthority, setDraftAuthority] = useState<AgentMemoryAuthority | null>(
    null,
  );
  const [voiceSubPage, setVoiceSubPage] = useState(false);
  const defaultsInputRef = useRef<HTMLInputElement | null>(null);

  const members = visibleMembers(snapshot.members);
  const offline = Boolean(snapshot.gatewayOffline);
  const currentAuthority = captureMemoryAuthority(snapshot);
  const authorityKey = JSON.stringify([
    currentAuthority.gatewayUrl,
    currentAuthority.sourceGeneration,
    currentAuthority.localOperatorName,
  ]);
  const gatewayUrl = currentAuthority.gatewayUrl;
  const draftMatchesAuthority = Boolean(
    mem.settings &&
      mem.settingsAuthority &&
      draftAuthority &&
      sameMemoryAuthority(mem.settingsAuthority, currentAuthority) &&
      sameMemoryAuthority(draftAuthority, currentAuthority),
  );

  // Sync editable fields whenever authoritative memory settings load or authority switches.
  useEffect(() => {
    if (!mem.settings || !mem.settingsAuthority || !sameMemoryAuthority(mem.settingsAuthority, currentAuthority)) {
      setDraftAuthority(null);
      setGlobalHigh(DEFAULT_AGENT_MEMORY_HIGH);
      setGlobalMax(DEFAULT_AGENT_MEMORY_MAX);
      setAgyCap(DEFAULT_AGY_GOMEMLIMIT);
      setAgyGogc(DEFAULT_AGY_GOGC);
      setGlobalError(null);
      setGlobalNotice(null);
      setAgyError(null);
      setAgyNotice(null);
      return;
    }
    setGlobalHigh(
      mem.settings.global.memoryHigh ??
        mem.settings.defaults.memoryHigh ??
        DEFAULT_AGENT_MEMORY_HIGH,
    );
    setGlobalMax(
      mem.settings.global.memoryMax ??
        mem.settings.defaults.memoryMax ??
        DEFAULT_AGENT_MEMORY_MAX,
    );
    const agyEnv =
      mem.settings.harnesses.agy?.env ??
      mem.settings.defaults.harnesses.agy?.env ??
      {};
    setAgyCap(agyEnv.GOMEMLIMIT ?? DEFAULT_AGY_GOMEMLIMIT);
    setAgyGogc(agyEnv.GOGC === "100" ? "100" : "50");
    setDraftAuthority(mem.settingsAuthority);
    setGlobalError(null);
    setAgyError(null);
  }, [mem.settings, mem.settingsAuthority, authorityKey]);

  // Retire an open restart review whenever the Gateway authority changes.
  useEffect(() => {
    setRestartTarget((prev) =>
      prev && sameMemoryAuthority(prev.authority, currentAuthority) ? prev : null,
    );
    setLifecycleError(null);
  }, [authorityKey]);

  const handleSaveGlobalLimits = async () => {
    if (!mem.settings || !draftMatchesAuthority) return;
    const liveAuthority = captureMemoryAuthority(ui.store.getSnapshot());
    if (
      !mem.settingsAuthority ||
      !sameMemoryAuthority(mem.settingsAuthority, currentAuthority) ||
      !sameMemoryAuthority(currentAuthority, liveAuthority)
    ) {
      setGlobalError("Gateway connection changed — review settings before saving again.");
      return;
    }
    setGlobalError(null);
    setGlobalNotice(null);
    const checked = validateMemoryLimitPair(globalHigh, globalMax);
    if (!checked.ok) {
      setGlobalError(checked.error);
      return;
    }
    const saved = await mem.save(
      {
        global: {
          memoryHigh: checked.memoryHigh,
          memoryMax: checked.memoryMax,
        },
        harnesses: mem.settings.harnesses,
        agents: mem.settings.agents,
      },
      liveAuthority,
    );
    if (saved) {
      setGlobalNotice("Default limits saved. Applies on each agent's next restart.");
    }
  };

  const handleSaveAgyCap = async () => {
    if (!mem.settings || !draftMatchesAuthority) return;
    const liveAuthority = captureMemoryAuthority(ui.store.getSnapshot());
    if (
      !mem.settingsAuthority ||
      !sameMemoryAuthority(mem.settingsAuthority, currentAuthority) ||
      !sameMemoryAuthority(currentAuthority, liveAuthority)
    ) {
      setAgyError("Gateway connection changed — review settings before saving again.");
      return;
    }
    setAgyError(null);
    setAgyNotice(null);
    const parsedCap = parseGoMemoryLimit(agyCap);
    if (!parsedCap.ok) {
      setAgyError(parsedCap.error);
      return;
    }
    const existingAgy = mem.settings.harnesses.agy ?? {};
    const nextHarnesses = {
      ...mem.settings.harnesses,
      agy: {
        ...existingAgy,
        env: {
          ...(existingAgy.env ?? {}),
          GOMEMLIMIT: parsedCap.normalized,
          GOGC: agyGogc,
        },
      },
    };
    const saved = await mem.save(
      {
        global: mem.settings.global,
        harnesses: nextHarnesses,
        agents: mem.settings.agents,
      },
      liveAuthority,
    );
    if (saved) {
      setAgyCap(parsedCap.normalized);
      setAgyNotice("Antigravity cap saved. Applies on next Antigravity restart.");
    }
  };

  const savedGlobalHigh =
    mem.settings?.global.memoryHigh ??
    mem.settings?.defaults.memoryHigh ??
    DEFAULT_AGENT_MEMORY_HIGH;
  const savedGlobalMax =
    mem.settings?.global.memoryMax ??
    mem.settings?.defaults.memoryMax ??
    DEFAULT_AGENT_MEMORY_MAX;
  const globalDirty =
    globalHigh.trim() !== savedGlobalHigh.trim() ||
    globalMax.trim() !== savedGlobalMax.trim();

  const savedAgyEnv =
    mem.settings?.harnesses.agy?.env ??
    mem.settings?.defaults.harnesses.agy?.env ??
    {};
  const savedAgyCap = savedAgyEnv.GOMEMLIMIT ?? DEFAULT_AGY_GOMEMLIMIT;
  const savedAgyGogc = savedAgyEnv.GOGC === "100" ? "100" : "50";
  const agyDirty =
    agyCap.trim() !== savedAgyCap.trim() || agyGogc !== savedAgyGogc;

  const current = SECTIONS.find((item) => item.id === section);
  const inspect = (member: NexusMember) =>
    openAgentPage(ui, "agent-memory", member);
  const restartMember = restartTarget
    ? (members.find(
        (m) => m.agentId === restartTarget.agentId && m.sessionId === restartTarget.sessionId,
      ) ?? null)
    : null;
  const running = members.filter((m) => m.presence === "busy").length;
  const live = members.filter((m) => isLivePresence(m.presence)).length;
  const usage = useAdminMemory(ui, null, section === "memory");
  const inUse = usage ? bytesLabel(usage.machine.currentBytes) : null;
  const dayAgo = Date.now() - 24 * 3600_000;
  const recentRestarts = usage
    ? usage.restarts.filter((r) => Date.parse(r.at) >= dayAgo).length
    : null;

  /** How a member stands, and whether it can be restarted from here. */
  const memberRow = (member: NexusMember) => {
    const runtime = exactRuntimeForAgentLifecycle(
      member,
      snapshot.runtimes,
    );
    const memberNode = remoteNodeOf(member);
    const allowRemoteOwner =
      !isRemoteMember(member) ||
      Boolean(ui.isOwnerRemoteNode?.(memberNode));
    const activeOp =
      gatewayUrl && member.agentId && member.sessionId
        ? (lifecycleOps.get(
            agentLifecycleTargetKey(
              gatewayUrl,
              member.agentId,
              member.sessionId,
              memberNode,
            ),
          ) ?? null)
        : null;
    const lifecycleAvail = resolveAgentLifecycleAvailability({
      status: snapshot.status,
      offline,
      member,
      runtime,
      operation: activeOp,
      remoteAllowed: allowRemoteOwner,
    });
    const lifecycleSettled =
      gatewayUrl && member.agentId && member.sessionId
        ? (ui.agentLifecycle?.getSettledResult(
            gatewayUrl,
            member.agentId,
            member.sessionId,
            memberNode,
          ) ?? null)
        : null;
    const lifecycleDisplay = formatAgentLifecycleStatus(
      activeOp,
      lifecycleSettled,
    );
    const showRestart = Boolean(
      lifecycleAvail.authorized &&
        lifecycleAvail.canRestart &&
        ui.runAgentLifecycleAction,
    );
    const status = agentStatus(member.presence, offline);
    return {
      key: `${member.agentId ?? "agent"}:${member.sessionId || member.name}`,
      memory: bytesLabel(readingFor(usage, member.agentId)?.currentBytes),
      status: status.label === "Working" ? "Running" : status.label,
      note: lifecycleDisplay,
      restart: showRestart ? () => {
        setLifecycleError(null);
        setRestartTarget({ agentId: member.agentId ?? null, sessionId: member.sessionId ?? null, authority: currentAuthority });
      } : undefined,
    };
  };

  const look = useSettingsLook();
  const gb = (raw: string) => Number.parseFloat(toGbField(raw)) || 0;
  const canSave = !mem.saving && !mem.loading && !offline && draftMatchesAuthority;
  const needsGateway = !usage && (offline || snapshot.status?.recordingMode === "bridge");
  const memoryRows = (
    <div data-testid="nexus-settings-memory">
      <section className="lens-rows nx-memory-now" aria-label="Agent memory today">
        <div>
          <p className="nx-memory-sum">{inUse ? <>{inUse} <span>in use</span></> : <span>{needsGateway ? "RAM readings are not available without the Gateway." : "No reading yet"}</span>}</p>
          <p>
            {live === 0 ? "No agents running." : `${live} ${live === 1 ? "agent" : "agents"}, ${running} at work.`}
            {recentRestarts === null ? null : recentRestarts === 0 ? " No restarts since yesterday."
              : ` ${recentRestarts} ${recentRestarts === 1 ? "restart" : "restarts"} since yesterday.`}
          </p>
        </div>
        {usage?.machine.history.length ? <div className="nx-memory-day">
          <MemoryBars history={usage.machine.history} testId="nexus-settings-memory-chart" />
          <p><span>Yesterday</span><span>Now</span></p>
        </div> : null}
      </section>
      {mem.error ? <p className="lens-rows-after" role="alert" data-tone="bad">{mem.error}</p> : null}
      <RowGroup title="Agents" rowId="agents">
        {lifecycleError ? <p role="alert" data-tone="bad">{lifecycleError}</p> : null}
        {members.map((member) => {
          const row = memberRow(member);
          return (
            <SettingLine key={row.key} label={member.name} lead={<Avatar m={member} snapshot={snapshot} />} stacked
              hint={`${row.memory ?? "No reading"}, ${row.status.toLowerCase()}`}>
              {row.note ? <StateWord>{row.note.shortLabel}</StateWord> : null}
              <RowButton kind="quiet" aria-label={`Look closer at ${member.name}`} onClick={() => inspect(member)}>Look closer</RowButton>
              {row.restart ? <RowButton aria-label={`Restart ${member.name}`} onClick={row.restart}>Restart</RowButton> : null}
            </SettingLine>
          );
        })}
        {members.length ? null : <p className="lens-rows-none">No agents yet.</p>}
      </RowGroup>
      {mem.settings ? <>
        <RowGroup title="Limits for each agent" rowId="limits" say="An agent with its own limits keeps them.">
          <SettingLine label="Slow down at" hint="The agent keeps working, only slower.">
            <NumberField label="Slow down at" value={gb(globalHigh)} min={0.5} max={512} step={0.5} unit="GB" disabled={mem.saving || offline}
              onChange={(value) => { setGlobalHigh(fromGbField(String(value), "G")); setGlobalNotice(null); setGlobalError(null); }} />
          </SettingLine>
          <SettingLine label="Stop at" hint="The agent stops, and starts again.">
            <NumberField label="Stop at" value={gb(globalMax)} min={0.5} max={512} step={0.5} unit="GB" disabled={mem.saving || offline}
              onChange={(value) => { setGlobalMax(fromGbField(String(value), "G")); setGlobalNotice(null); setGlobalError(null); }} />
          </SettingLine>
          <SaveLine changed={globalDirty} saving={mem.saving} canSave={canSave} error={globalError} note={globalNotice && "Saved. It counts when an agent starts again."}
            onUndo={() => { setGlobalHigh(savedGlobalHigh); setGlobalMax(savedGlobalMax); setGlobalError(null); }} onSave={() => void handleSaveGlobalLimits()} />
        </RowGroup>
        <RowGroup title="Antigravity">
          <SettingLine label="Stop at">
            <NumberField label="Antigravity, stop at" value={gb(agyCap)} min={0.5} max={512} step={0.5} unit="GB" disabled={mem.saving || offline}
              onChange={(value) => { setAgyCap(fromGbField(String(value), "GiB")); setAgyNotice(null); setAgyError(null); }} />
          </SettingLine>
          <SettingLine label="Free up memory">
            <OneOf label="Antigravity, free up memory" value={agyGogc} disabled={mem.saving || offline}
              options={[{ value: "50", label: "More often" }, { value: "100", label: "Normal" }]} onChange={(value) => { setAgyGogc(value); setAgyNotice(null); }} />
          </SettingLine>
          <SaveLine changed={agyDirty} saving={mem.saving} canSave={canSave} error={agyError} note={agyNotice && "Saved. It counts when Antigravity starts again."}
            onUndo={() => { setAgyCap(savedAgyCap); setAgyGogc(savedAgyGogc); setAgyError(null); }} onSave={() => void handleSaveAgyCap()} />
        </RowGroup>
      </> : mem.unavailable ? <p className="lens-rows-none">Limits can’t be set on this Nexus.</p> : <div className="nx-memory-wait" />}
    </div>
  );

  return (
    <DetailPage data-hosted={hosted || undefined} className="nx-settings" data-testid="nexus-settings">
      {offline ? (
        <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
      ) : null}

      {hosted || (section === "voice" && voiceSubPage) ? null : (
        <>
      <PageHeader
        eyebrow="Settings"
        title={current?.label ?? "Settings"}
        subtitle={current?.subtitle ?? "Choose a section."}
      />
      <SegmentedTabs
        ariaLabel="Nexus settings sections"
        items={SECTIONS.map(({ id, tab }) => ({ id, label: tab }))}
        value={section === "unavailable" ? ("" as NexusSettingsSection) : section}
        onChange={onSection}
      />
        </>
      )}

          {section === "memory" && look ? memoryRows : section === "memory" ? (
            <div className="nx-stack" data-testid="nexus-settings-memory">
              <section className="nx-panel nx-mem-hero" aria-label="Agent memory today">
                <div>
                  <div className="nx-page-eyebrow">Agent memory · Today</div>
                  <h2>{inUse ? `${inUse} in use` : needsGateway ? "RAM readings are not available without the Gateway." : "Memory in use is not available yet"}</h2>
                  <p>
                    {live === 0
                      ? "No agents running."
                      : `${live} ${live === 1 ? "agent" : "agents"} online · ${running} working.`}
                    {recentRestarts === null
                      ? null
                      : recentRestarts === 0
                        ? " No restarts in the last 24 hours."
                        : ` ${recentRestarts} ${recentRestarts === 1 ? "restart" : "restarts"} in the last 24 hours.`}
                  </p>
                </div>
                <div className="nx-mem-chart">
                  {usage?.machine.history.length ? (
                    <MemoryBars history={usage.machine.history} testId="nexus-settings-memory-chart" />
                  ) : (
                    <span className="nx-mem-chart-empty" aria-hidden="true">No readings</span>
                  )}
                  <div className="nx-mem-axis">
                    <span>00:00</span>
                    <span>12:00</span>
                    <span>Now</span>
                  </div>
                </div>
              </section>
              {mem.error ? (
                <p className="nx-form-error" role="alert">
                  {mem.error}
                </p>
              ) : null}
              <div className="nx-split">
                <Panel data-settings-row="agents" title="Agents">
                  {lifecycleError ? (
                    <p className="nx-form-error" role="alert">
                      {lifecycleError}
                    </p>
                  ) : null}
                  {members.length === 0 ? (
                    <StatePanel
                      title="No agents yet"
                      body="No agents registered on this Gateway yet."
                    />
                  ) : (
                    members.map((member) => {
                      const row = memberRow(member);
                      return (
                        <ListRow
                          key={row.key}
                          leading={<Avatar m={member} snapshot={snapshot} />}
                          title={
                            <button
                              type="button"
                              className="nx-list-title-btn"
                              onClick={() => inspect(member)}
                            >
                              {member.name}
                            </button>
                          }
                          subtitle={`${row.memory ?? "No reading"} · ${row.status}`}
                          trailing={
                            <>
                              {row.note ? (
                                <StatusPill title={row.note.detailLabel}>
                                  {row.note.shortLabel}
                                </StatusPill>
                              ) : null}
                              {row.restart ? (
                                <Button variant="outline" onClick={row.restart}>
                                  Restart
                                </Button>
                              ) : null}
                            </>
                          }
                        />
                      );
                    })
                  )}
                  {members[0] ? (
                    <div className="nx-page-actions nx-inspect-row">
                      <Button variant="outline" onClick={() => inspect(members[0]!)}>
                        <Activity size={15} aria-hidden="true" />
                        Inspect {members[0].name}
                      </Button>
                    </div>
                  ) : null}
                </Panel>

                <div className="nx-stack" data-settings-row="limits">
                  {mem.settings ? (
                    <>
                      <Panel title="Default limits" className="nx-form-panel" aria-label="Default memory limits">
                        {hosted && <p className="nx-panel-note">These limits apply to each agent on this machine unless it has its own limits.</p>}
                        <div className="nx-form-pair">
                          <FormField label="Slow down at (GB)">
                            <Input
                              ref={defaultsInputRef}
                              value={toGbField(globalHigh)}
                              placeholder={toGbField(DEFAULT_AGENT_MEMORY_HIGH)}
                              disabled={mem.saving || offline}
                              onChange={(e) => {
                                setGlobalHigh(fromGbField(e.currentTarget.value, "G"));
                                setGlobalNotice(null);
                                setGlobalError(null);
                              }}
                            />
                          </FormField>
                          <FormField label="Stop at (GB)">
                            <Input
                              value={toGbField(globalMax)}
                              placeholder={toGbField(DEFAULT_AGENT_MEMORY_MAX)}
                              disabled={mem.saving || offline}
                              onChange={(e) => {
                                setGlobalMax(fromGbField(e.currentTarget.value, "G"));
                                setGlobalNotice(null);
                                setGlobalError(null);
                              }}
                            />
                          </FormField>
                        </div>
                        {globalError ? (
                          <p className="nx-form-error" role="alert">
                            {globalError}
                          </p>
                        ) : null}
                        {globalNotice ? (
                          <p className="nx-panel-note" role="status">
                            {globalNotice}
                          </p>
                        ) : null}
                        <Button
                          variant="primary"
                          className="nx-wide-btn"
                          disabled={
                            mem.saving ||
                            mem.loading ||
                            offline ||
                            !draftMatchesAuthority ||
                            !globalDirty
                          }
                          onClick={() => void handleSaveGlobalLimits()}
                        >
                          {mem.saving ? "Saving…" : "Save limits"}
                        </Button>
                      </Panel>

                      <Panel
                        title={
                          <>
                            <HarnessMark kind="agy" />
                            Antigravity
                          </>
                        }
                        className="nx-form-panel"
                        aria-label="Antigravity memory cap"
                      >
                        <FormField label="Memory cap (GB)">
                          <Input
                            value={toGbField(agyCap)}
                            placeholder={DEFAULT_AGY_GOMEMLIMIT}
                            disabled={mem.saving || offline}
                            onChange={(e) => {
                              setAgyCap(fromGbField(e.currentTarget.value, "GiB"));
                              setAgyNotice(null);
                              setAgyError(null);
                            }}
                          />
                        </FormField>
                        <FormField label="Garbage collection">
                          <Select
                            value={agyGogc}
                            disabled={mem.saving || offline}
                            onChange={(e) => {
                              setAgyGogc(e.currentTarget.value === "100" ? "100" : "50");
                              setAgyNotice(null);
                            }}
                          >
                            <option value="100">Normal</option>
                            <option value="50">More often</option>
                          </Select>
                        </FormField>
                        {agyError ? (
                          <p className="nx-form-error" role="alert">
                            {agyError}
                          </p>
                        ) : null}
                        {agyNotice ? (
                          <p className="nx-panel-note" role="status">
                            {agyNotice}
                          </p>
                        ) : null}
                        <Button
                          variant="outline"
                          className="nx-wide-btn"
                          disabled={
                            mem.saving ||
                            mem.loading ||
                            offline ||
                            !draftMatchesAuthority ||
                            !agyDirty
                          }
                          aria-label="Save Antigravity cap"
                          onClick={() => void handleSaveAgyCap()}
                        >
                          {mem.saving ? "Saving…" : "Save"}
                        </Button>
                      </Panel>
                    </>
                  ) : (
                    <Panel title="Default limits">
                      <StatePanel
                        tone={mem.unavailable ? "unavailable" : "loading"}
                        title={
                          mem.unavailable
                            ? "Memory limit settings are not available on this Gateway."
                            : "Loading limits…"
                        }
                      />
                    </Panel>
                  )}
                </div>
              </div>
            </div>
          ) : section === "voice" ? (
            <VoiceSettings ui={ui} initialModel={voiceModel} onSubPage={setVoiceSubPage} />
          ) : section === "unavailable" ? (
            <section
              className="nx-settings-panel"
              data-testid="nexus-settings-unavailable"
            >
              <p className="nx-settings-note">
                This settings page isn't available yet.
              </p>
            </section>
          ) : section === "devices" ? (
            <div data-settings-row="remote-access" data-testid="nexus-settings-devices">
              <DevicesRemoteAccessView
                ui={ui}
                embedded
                onBack={onBack}
                onOpenPeerLinks={() =>
                  ui.ctx.nav.openSurface(
                    "nexus",
                    { view: "links" },
                    { title: "Nexus" },
                  )
                }
              />
            </div>
          ) : (
            <GatewaySettings
              ui={ui}
              onSetGateway={onSetGateway}
              onDevices={() => onSection("devices")}
            />
          )}
      {restartMember && restartTarget &&
      sameMemoryAuthority(restartTarget.authority, currentAuthority) ? (
        <RestartAgentDialog
          ui={ui}
          member={restartMember}
          limitLabel={gbLabel(
            mem.settings
              ? resolveEffectiveMemoryLimits(
                  mem.settings,
                  harnessKind(restartMember.agent),
                  restartMember.agentId,
                ).memoryMax
              : null,
          )}
          onClose={() => setRestartTarget(null)}
        />
      ) : null}
    </DetailPage>
  );
}
