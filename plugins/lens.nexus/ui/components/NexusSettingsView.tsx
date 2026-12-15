import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, ChevronRight, Cpu, Mic, RefreshCw, Server, Smartphone } from "lucide-react";
import { humanErrorMessage } from "@/lib/humanErrors";
import { VoiceSettings } from "./VoiceSettings";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import {
  agentActivityLine,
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
  formatLimitPair,
  parseGoMemoryLimit,
  resolveEffectiveMemoryLimits,
  sameMemoryAuthority,
  useAgentMemorySettings,
  validateMemoryLimitPair,
  type AgentMemoryAuthority,
} from "../memorySettingsApi";
import { Identicon } from "../identicon";
import { HarnessMark } from "../shared";
import { AgentMemoryModal } from "./AgentMemoryModal";
import { DevicesRemoteAccessView } from "./DevicesRemoteAccessView";
import { GatewayForm, GatewayOfflineMark } from "./StatusBanner";

export type NexusSettingsSection = "memory" | "devices" | "gateway" | "voice";

const SECTIONS: readonly {
  id: NexusSettingsSection;
  label: string;
  Icon: typeof Cpu;
}[] = [
  { id: "memory", label: "Memory & restarts", Icon: Cpu },
  { id: "devices", label: "Devices & remote access", Icon: Smartphone },
  { id: "gateway", label: "Gateway", Icon: Server },
  { id: "voice", label: "Voice", Icon: Mic },
];

const EMPTY_LIFECYCLE_OPS: ReadonlyMap<string, AgentLifecycleOperation> =
  new Map();
const NOOP_LIFECYCLE_SUB = () => () => {};

type PendingRestartConfirm = {
  rowKey: string;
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
  ui,
  section,
  onSection,
  onBack,
  onSetGateway,
}: {
  ui: NexusUi;
  section: NexusSettingsRoute;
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
  const mem = useAgentMemorySettings(ui, snapshot);
  const [inspectTarget, setInspectTarget] = useState<{
    member: NexusMember;
    authority: AgentMemoryAuthority;
  } | null>(null);
  const [confirmState, setConfirmState] =
    useState<PendingRestartConfirm | null>(null);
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
  const defaultsInputRef = useRef<HTMLInputElement | null>(null);
  const idPrefix = useId();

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

  // Retire any open restart confirmation and inspected agent modal whenever the Gateway authority changes.
  useEffect(() => {
    setConfirmState((prev) =>
      prev && sameMemoryAuthority(prev.authority, currentAuthority)
        ? prev
        : null,
    );
    setInspectTarget((prev) =>
      prev && sameMemoryAuthority(prev.authority, currentAuthority)
        ? prev
        : null,
    );
    setLifecycleError(null);
  }, [authorityKey]);

  // Synchronous render-time authority check so even an in-place snapshot rerender retires stale intent immediately.
  const activeConfirm =
    confirmState &&
    sameMemoryAuthority(confirmState.authority, currentAuthority)
      ? confirmState
      : null;

  const activeInspectMember =
    inspectTarget && sameMemoryAuthority(inspectTarget.authority, currentAuthority)
      ? inspectTarget.member
      : null;

  const liveInspectMember = activeInspectMember
    ? (members.find(
        (m) =>
          (m.agentId && m.agentId === activeInspectMember.agentId) ||
          (m.sessionId && m.sessionId === activeInspectMember.sessionId) ||
          m.name === activeInspectMember.name,
      ) ?? activeInspectMember)
    : null;

  const handleConfirmRestart = async (
    member: NexusMember,
    captured: PendingRestartConfirm,
  ) => {
    setConfirmState(null);
    setLifecycleError(null);
    const liveAuthority = captureMemoryAuthority(ui.store.getSnapshot());
    if (
      !sameMemoryAuthority(captured.authority, liveAuthority) ||
      (captured.agentId ?? null) !== (member.agentId ?? null) ||
      (captured.sessionId ?? null) !== (member.sessionId ?? null)
    ) {
      setLifecycleError(
        "Gateway connection changed — please confirm the restart again.",
      );
      return;
    }
    try {
      await ui.runAgentLifecycleAction!(member, "restart");
    } catch (err) {
      setLifecycleError(
        humanErrorMessage(err, "Could not restart agent."),
      );
    }
  };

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

  return (
    <div className="nx-dash nx-settings" data-testid="nexus-settings">
      {offline ? (
        <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
      ) : null}

      <nav className="nx-crumb" aria-label="Breadcrumb">
        <button type="button" className="nx-crumb-btn" onClick={onBack}>
          <ArrowLeft size={13} aria-hidden="true" />
          <span>Nexus</span>
        </button>
        <span className="nx-crumb-sep" aria-hidden="true">
          /
        </span>
        <span className="nx-crumb-cur">Settings</span>
      </nav>

      <header className="nx-hero">
        <div className="nx-hero-copy">
          <h1>Nexus settings</h1>
          <p>
            Settings of the Nexus plugin: how agents on the bus are run and
            looked after.
          </p>
        </div>
      </header>

      <div className="nx-settings-grid">
        <nav className="nx-settings-nav" aria-label="Nexus settings sections">
          {SECTIONS.map(({ id, label, Icon }) => {
            const active = section === id;
            return (
              <button
                key={id}
                type="button"
                className={`nx-settings-nav-item${active ? " is-active" : ""}`}
                aria-current={active ? "page" : undefined}
                onClick={() => onSection(id)}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>

        <div className="nx-settings-body">
          {section === "memory" ? (
            <div
              className="nx-settings-stack"
              data-testid="nexus-settings-memory"
            >
              <div className="nx-settings-head">
                <h2>Memory &amp; restarts</h2>
                <p className="nx-settings-note">
                  Set memory limits for agents on this Gateway and restart an
                  agent in place. Idle restart is not available yet.
                </p>
              </div>

              {mem.error ? (
                <p className="nx-sec-err" role="alert">
                  {mem.error}
                </p>
              ) : null}

              {mem.settings ? (
                <>
                  <section
                    className="nx-settings-panel"
                    aria-label="Default memory limits"
                  >
                    <div className="nx-settings-panel-head">
                      <h3>Default limits</h3>
                      <span className="nx-settings-note">
                        Applies on each agent&apos;s next restart.
                      </span>
                    </div>
                    <div className="nx-mem-fields">
                      <label
                        className="nx-mem-field"
                        htmlFor={`${idPrefix}-global-high`}
                      >
                        <span>Slow down at</span>
                        <input
                          ref={defaultsInputRef}
                          id={`${idPrefix}-global-high`}
                          className="nx-mem-input"
                          type="text"
                          value={globalHigh}
                          placeholder={DEFAULT_AGENT_MEMORY_HIGH}
                          disabled={mem.saving || offline}
                          onChange={(e) => {
                            setGlobalHigh(e.target.value);
                            setGlobalNotice(null);
                            setGlobalError(null);
                          }}
                        />
                      </label>
                      <label
                        className="nx-mem-field"
                        htmlFor={`${idPrefix}-global-max`}
                      >
                        <span>Stop at</span>
                        <input
                          id={`${idPrefix}-global-max`}
                          className="nx-mem-input"
                          type="text"
                          value={globalMax}
                          placeholder={DEFAULT_AGENT_MEMORY_MAX}
                          disabled={mem.saving || offline}
                          onChange={(e) => {
                            setGlobalMax(e.target.value);
                            setGlobalNotice(null);
                            setGlobalError(null);
                          }}
                        />
                      </label>
                    </div>
                    {globalError ? (
                      <p className="nx-sec-err" role="alert">
                        {globalError}
                      </p>
                    ) : null}
                    {globalNotice ? (
                      <p className="nx-settings-note" role="status">
                        {globalNotice}
                      </p>
                    ) : null}
                    <div className="nx-mem-actions">
                      <button
                        type="button"
                        className="nx-qbtn nx-qbtn-pri"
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
                      </button>
                    </div>
                  </section>

                  <section
                    className="nx-settings-panel"
                    aria-label="Antigravity memory cap"
                  >
                    <div className="nx-settings-panel-head">
                      <h3>Antigravity</h3>
                      <span className="nx-settings-note">
                        Shared runtime memory cap for Antigravity agents.
                      </span>
                    </div>
                    <div className="nx-mem-fields">
                      <label
                        className="nx-mem-field"
                        htmlFor={`${idPrefix}-agy-cap`}
                      >
                        <span>Memory cap</span>
                        <input
                          id={`${idPrefix}-agy-cap`}
                          className="nx-mem-input"
                          type="text"
                          value={agyCap}
                          placeholder={DEFAULT_AGY_GOMEMLIMIT}
                          disabled={mem.saving || offline}
                          onChange={(e) => {
                            setAgyCap(e.target.value);
                            setAgyNotice(null);
                            setAgyError(null);
                          }}
                        />
                      </label>
                      <div className="nx-mem-field">
                        <span>Garbage collection</span>
                        <div
                          className="nx-seg"
                          role="group"
                          aria-label="Antigravity garbage collection"
                        >
                          <button
                            type="button"
                            className={`nx-seg-btn${agyGogc === "100" ? " is-active" : ""}`}
                            aria-pressed={agyGogc === "100"}
                            disabled={mem.saving || offline}
                            onClick={() => {
                              setAgyGogc("100");
                              setAgyNotice(null);
                            }}
                          >
                            Normal
                          </button>
                          <button
                            type="button"
                            className={`nx-seg-btn${agyGogc === "50" ? " is-active" : ""}`}
                            aria-pressed={agyGogc === "50"}
                            disabled={mem.saving || offline}
                            onClick={() => {
                              setAgyGogc("50");
                              setAgyNotice(null);
                            }}
                          >
                            More often
                          </button>
                        </div>
                      </div>
                    </div>
                    <details className="nx-disclosure">
                      <summary>
                        <ChevronRight size={13} aria-hidden="true" />
                        <span>What this sets</span>
                      </summary>
                      <dl className="nx-disclosure-dl">
                        <dt>Memory cap</dt>
                        <dd>
                          <code>GOMEMLIMIT={agyCap.trim() || DEFAULT_AGY_GOMEMLIMIT}</code>
                        </dd>
                        <dt>Garbage collection</dt>
                        <dd>
                          <code>GOGC={agyGogc}</code>
                        </dd>
                        <dt>System limits</dt>
                        <dd>
                          <code>
                            MemoryHigh={globalHigh.trim() || DEFAULT_AGENT_MEMORY_HIGH},{" "}
                            MemoryMax={globalMax.trim() || DEFAULT_AGENT_MEMORY_MAX}
                          </code>
                        </dd>
                      </dl>
                    </details>
                    {agyError ? (
                      <p className="nx-sec-err" role="alert">
                        {agyError}
                      </p>
                    ) : null}
                    {agyNotice ? (
                      <p className="nx-settings-note" role="status">
                        {agyNotice}
                      </p>
                    ) : null}
                    <div className="nx-mem-actions">
                      <button
                        type="button"
                        className="nx-qbtn"
                        disabled={
                          mem.saving ||
                          mem.loading ||
                          offline ||
                          !draftMatchesAuthority ||
                          !agyDirty
                        }
                        onClick={() => void handleSaveAgyCap()}
                      >
                        {mem.saving ? "Saving…" : "Save Antigravity cap"}
                      </button>
                    </div>
                  </section>
                </>
              ) : mem.unavailable ? (
                <p className="nx-settings-note">
                  Memory limit settings are not available on this Gateway.
                </p>
              ) : null}

              <div className="nx-settings-subhead">
                <h3>Agents</h3>
                <span className="nx-settings-note">
                  Click an agent to customise its memory limits or view restarts.
                </span>
              </div>

              {lifecycleError ? (
                <p className="nx-sec-err" role="alert">
                  {lifecycleError}
                </p>
              ) : null}

              <div className="nx-hairline-list">
                {members.length === 0 ? (
                  <div className="nx-empty-row">
                    No agents registered on this Gateway yet.
                  </div>
                ) : (
                  members.map((member) => {
                    const rowKey = `${member.agentId ?? "agent"}:${member.sessionId || member.name}`;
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
                    const isConfirming = Boolean(
                      activeConfirm &&
                        activeConfirm.rowKey === rowKey &&
                        (activeConfirm.agentId ?? null) ===
                          (member.agentId ?? null) &&
                        (activeConfirm.sessionId ?? null) ===
                          (member.sessionId ?? null),
                    );
                    const effectiveLimits = mem.settings
                      ? resolveEffectiveMemoryLimits(
                          mem.settings,
                          harnessKind(member.agent),
                          member.agentId,
                        )
                      : null;
                    const subline =
                      !offline && member.currentWork?.trim()
                        ? agentActivityLine(member)
                        : isLivePresence(member.presence)
                          ? "Idle"
                          : "Offline";

                    return (
                      <div className="nx-hrow" key={rowKey}>
                        <button
                          type="button"
                          className="nx-hrow-agent-btn"
                          onClick={() =>
                            setInspectTarget({
                              member,
                              authority: currentAuthority,
                            })
                          }
                        >
                          <span className="nx-agent-av">
                            <Identicon name={member.name} />
                          </span>
                          <span className="nx-hrow-mid">
                            <span className="nx-hrow-title">{member.name}</span>
                            <span className="nx-hrow-sub">{subline}</span>
                          </span>
                        </button>
                        {effectiveLimits ? (
                          <span
                            className={`nx-tag${effectiveLimits.isCustom ? " nx-tag-accent" : ""}`}
                            title={
                              effectiveLimits.isCustom
                                ? "Custom per-agent memory limits"
                                : "Using default memory limits"
                            }
                          >
                            {effectiveLimits.isCustom ? "Custom" : "Defaults"} ·{" "}
                            {formatLimitPair(
                              effectiveLimits.memoryHigh,
                              effectiveLimits.memoryMax,
                            )}
                          </span>
                        ) : null}
                        <span className="nx-mem-noreading">No reading</span>
                        <span
                          className="nx-hrow-harness"
                          title={member.agent}
                          aria-hidden="true"
                        >
                          <HarnessMark kind={harnessKind(member.agent)} />
                        </span>
                        {lifecycleDisplay ? (
                          <span
                            className="nx-tag"
                            title={lifecycleDisplay.detailLabel}
                          >
                            {lifecycleDisplay.shortLabel}
                          </span>
                        ) : null}
                        {showRestart ? (
                          isConfirming && activeConfirm ? (
                            <span className="nx-confirm-inline">
                              <button
                                type="button"
                                className="nx-qbtn"
                                onClick={() => setConfirmState(null)}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                className="nx-qbtn nx-qbtn-pri"
                                onClick={() =>
                                  void handleConfirmRestart(
                                    member,
                                    activeConfirm,
                                  )
                                }
                              >
                                Confirm restart
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="nx-qbtn"
                              onClick={() => {
                                setLifecycleError(null);
                                setConfirmState({
                                  rowKey,
                                  agentId: member.agentId ?? null,
                                  sessionId: member.sessionId ?? null,
                                  authority: currentAuthority,
                                });
                              }}
                            >
                              <RefreshCw size={12} aria-hidden="true" />
                              <span>Restart now</span>
                            </button>
                          )
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          ) : section === "voice" ? (
            <VoiceSettings ui={ui} />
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
            <div data-testid="nexus-settings-devices">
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
            <section
              className="nx-settings-panel"
              data-testid="nexus-settings-gateway"
            >
              <div className="nx-settings-panel-head">
                <h2>Gateway connection</h2>
                <span className="nx-tag">
                  {snapshot.status?.connected ? "Connected" : "Disconnected"}
                </span>
              </div>
              <p className="nx-settings-note">
                Current Gateway:{" "}
                <code>{snapshot.status?.gatewayUrl ?? "auto-detect"}</code>
              </p>
              <GatewayForm onSetGateway={onSetGateway} />
            </section>
          )}
        </div>
      </div>

      {liveInspectMember ? (
        <AgentMemoryModal
          ui={ui}
          member={liveInspectMember}
          initialTab="memory"
          memorySettings={mem}
          onEditDefaults={() => {
            setInspectTarget(null);
            onSection("memory");
            requestAnimationFrame(() => defaultsInputRef.current?.focus());
          }}
          onClose={() => setInspectTarget(null)}
        />
      ) : null}
    </div>
  );
}
