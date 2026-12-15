import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { RefreshCw, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import {
  agentActivityLine,
  harnessKind,
  harnessLabel,
  isLivePresence,
  shortSession,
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
  formatLimitPair,
  resolveEffectiveMemoryLimits,
  sameMemoryAuthority,
  useAgentMemorySettings,
  validateMemoryLimitPair,
  type AgentMemoryAuthority,
} from "../memorySettingsApi";
import { Identicon } from "../identicon";
import { HarnessMark } from "../shared";

export type AgentModalTab = "details" | "memory";

const EMPTY_LIFECYCLE_OPS: ReadonlyMap<string, AgentLifecycleOperation> =
  new Map();
const NOOP_LIFECYCLE_SUB = () => () => {};

type PendingModalRestartConfirm = {
  agentId: string | null;
  sessionId: string | null;
  authority: AgentMemoryAuthority;
};

type MemorySettingsController = ReturnType<typeof useAgentMemorySettings>;

export function AgentMemoryModal({
  ui,
  member,
  initialTab = "memory",
  memorySettings,
  onEditDefaults,
  onClose,
}: {
  ui: NexusUi;
  member: NexusMember;
  initialTab?: AgentModalTab;
  memorySettings?: MemorySettingsController;
  onEditDefaults?: () => void;
  onClose: () => void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const ownedMem = useAgentMemorySettings(ui, snapshot);
  const mem = memorySettings ?? ownedMem;
  const lifecycleOps = useSyncExternalStore(
    ui.subscribeAgentLifecycle ?? NOOP_LIFECYCLE_SUB,
    ui.getAgentLifecycleSnapshot ?? (() => EMPTY_LIFECYCLE_OPS),
    () => EMPTY_LIFECYCLE_OPS,
  );
  const [tab, setTab] = useState<AgentModalTab>(initialTab);
  const [confirmState, setConfirmState] =
    useState<PendingModalRestartConfirm | null>(null);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [limitMode, setLimitMode] = useState<"defaults" | "custom">("defaults");
  const [customHigh, setCustomHigh] = useState(DEFAULT_AGENT_MEMORY_HIGH);
  const [customMax, setCustomMax] = useState(DEFAULT_AGENT_MEMORY_MAX);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [limitNotice, setLimitNotice] = useState<string | null>(null);
  const activeTabRef = useRef<HTMLButtonElement | null>(null);
  const deliberateHandoffRef = useRef(false);
  const idPrefix = useId();

  const offline = Boolean(snapshot.gatewayOffline);
  const currentAuthority = captureMemoryAuthority(snapshot);
  const authorityKey = JSON.stringify([
    currentAuthority.gatewayUrl,
    currentAuthority.sourceGeneration,
    currentAuthority.localOperatorName,
  ]);
  const gatewayUrl = currentAuthority.gatewayUrl;
  const runtime = exactRuntimeForAgentLifecycle(member, snapshot.runtimes);
  const activeOp =
    gatewayUrl && member.agentId && member.sessionId
      ? (lifecycleOps.get(
          agentLifecycleTargetKey(gatewayUrl, member.agentId, member.sessionId),
        ) ?? null)
      : null;
  const lifecycleAvail = resolveAgentLifecycleAvailability({
    status: snapshot.status,
    offline,
    member,
    runtime,
    operation: activeOp,
  });
  const lifecycleSettled =
    gatewayUrl && member.agentId && member.sessionId
      ? (ui.agentLifecycle?.getSettledResult(
          gatewayUrl,
          member.agentId,
          member.sessionId,
        ) ?? null)
      : null;
  const lifecycleDisplay = formatAgentLifecycleStatus(
    activeOp,
    lifecycleSettled,
  );
  const canRestart = Boolean(
    lifecycleAvail.authorized &&
      lifecycleAvail.canRestart &&
      ui.runAgentLifecycleAction,
  );
  const stateLabel =
    !offline && member.currentWork?.trim()
      ? agentActivityLine(member)
      : isLivePresence(member.presence)
        ? "Idle"
        : "Offline";

  const agentId = member.agentId ?? null;
  const effectiveLimits = mem.settings
    ? resolveEffectiveMemoryLimits(
        mem.settings,
        harnessKind(member.agent),
        agentId,
      )
    : null;
  const inheritedLimits = mem.settings
    ? resolveEffectiveMemoryLimits(mem.settings, harnessKind(member.agent), null)
    : null;

  useEffect(() => {
    if (!mem.settings) return;
    const agentOv = agentId ? mem.settings.agents[agentId] : undefined;
    const hasCustom = Boolean(
      agentOv && (agentOv.memoryHigh?.trim() || agentOv.memoryMax?.trim()),
    );
    setLimitMode(hasCustom ? "custom" : "defaults");
    setCustomHigh(
      agentOv?.memoryHigh ??
        inheritedLimits?.memoryHigh ??
        mem.settings.defaults.memoryHigh ??
        DEFAULT_AGENT_MEMORY_HIGH,
    );
    setCustomMax(
      agentOv?.memoryMax ??
        inheritedLimits?.memoryMax ??
        mem.settings.defaults.memoryMax ??
        DEFAULT_AGENT_MEMORY_MAX,
    );
    setLimitError(null);
  }, [mem.settings, agentId, authorityKey]);

  // Retire open restart confirmation if the Gateway authority or member identity changes.
  useEffect(() => {
    setConfirmState((prev) =>
      prev &&
      sameMemoryAuthority(prev.authority, currentAuthority) &&
      prev.agentId === (member.agentId ?? null) &&
      prev.sessionId === (member.sessionId ?? null)
        ? prev
        : null,
    );
    setLifecycleError(null);
  }, [authorityKey, member.agentId, member.sessionId]);

  const activeConfirm =
    confirmState &&
    sameMemoryAuthority(confirmState.authority, currentAuthority) &&
    confirmState.agentId === (member.agentId ?? null) &&
    confirmState.sessionId === (member.sessionId ?? null)
      ? confirmState
      : null;

  const handleConfirmRestart = async (captured: PendingModalRestartConfirm) => {
    setConfirmState(null);
    setLifecycleError(null);
    const liveAuthority = captureMemoryAuthority(ui.store.getSnapshot());
    if (
      !sameMemoryAuthority(captured.authority, liveAuthority) ||
      captured.agentId !== (member.agentId ?? null) ||
      captured.sessionId !== (member.sessionId ?? null)
    ) {
      setLifecycleError(
        "Gateway connection changed — please confirm the restart again.",
      );
      return;
    }
    try {
      await ui.runAgentLifecycleAction?.(member, "restart");
    } catch (err) {
      setLifecycleError(
        humanErrorMessage(err, "Could not restart agent."),
      );
    }
  };

  const handleSaveAgentLimits = async (nextMode: "defaults" | "custom") => {
    if (!mem.settings || !agentId) return;
    const liveAuthority = captureMemoryAuthority(ui.store.getSnapshot());
    if (
      !mem.settingsAuthority ||
      !sameMemoryAuthority(mem.settingsAuthority, currentAuthority) ||
      !sameMemoryAuthority(currentAuthority, liveAuthority)
    ) {
      setLimitError("Gateway connection changed — review settings before saving again.");
      return;
    }
    setLimitError(null);
    setLimitNotice(null);
    const nextAgents = { ...mem.settings.agents };
    if (nextMode === "defaults") {
      const existing = nextAgents[agentId];
      if (existing?.env && Object.keys(existing.env).length > 0) {
        nextAgents[agentId] = { env: existing.env };
      } else {
        delete nextAgents[agentId];
      }
    } else {
      const checked = validateMemoryLimitPair(customHigh, customMax);
      if (!checked.ok) {
        setLimitError(checked.error);
        return;
      }
      const existing = nextAgents[agentId];
      nextAgents[agentId] = {
        ...(existing?.env ? { env: existing.env } : {}),
        memoryHigh: checked.memoryHigh,
        memoryMax: checked.memoryMax,
      };
    }
    const saved = await mem.save(
      {
        global: mem.settings.global,
        harnesses: mem.settings.harnesses,
        agents: nextAgents,
      },
      liveAuthority,
    );
    if (saved) {
      setLimitMode(nextMode);
      setLimitNotice(
        nextMode === "defaults"
          ? "Using default limits. Applies on next restart."
          : "Custom limits saved. Applies on next restart.",
      );
    }
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="nx-agent-modal-overlay" />
        <Dialog.Content
          className="nx-agent-modal"
          aria-label={`${member.name} details`}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            if (activeTabRef.current) {
              event.preventDefault();
              activeTabRef.current.focus();
            }
          }}
          onCloseAutoFocus={(event) => {
            if (deliberateHandoffRef.current) {
              event.preventDefault();
            }
          }}
        >
          <div className="nx-agent-modal-titlebar">
            <Dialog.Title asChild>
              <h2>
                <div className="nx-agent-modal-head">
                  <span className="nx-agent-av">
                    <Identicon name={member.name} />
                  </span>
                  <span className="nx-agent-modal-name">{member.name}</span>
                  <span className="nx-agent-modal-meta">
                    {[member.role, harnessLabel(harnessKind(member.agent))]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
              </h2>
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="nx-icon-btn"
                aria-label="Close"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>
          <div className="nx-agent-modal-content">
      <div
        className="nx-agent-modal-tabs"
        role="tablist"
        aria-label="Agent sections"
      >
        <button
          ref={tab === "details" ? activeTabRef : undefined}
          type="button"
          role="tab"
          aria-selected={tab === "details"}
          className={`nx-agent-modal-tab${tab === "details" ? " is-active" : ""}`}
          onClick={() => setTab("details")}
        >
          Details
        </button>
        <button
          ref={tab === "memory" ? activeTabRef : undefined}
          type="button"
          role="tab"
          aria-selected={tab === "memory"}
          className={`nx-agent-modal-tab${tab === "memory" ? " is-active" : ""}`}
          onClick={() => setTab("memory")}
        >
          Memory &amp; restarts
        </button>
      </div>

      {tab === "memory" ? (
        <div
          className="nx-agent-modal-body"
          role="tabpanel"
          data-testid="agent-memory-tab"
        >
          <p className="nx-settings-note">
            Memory readings and idle restart are not available yet.
          </p>

          {mem.settings && agentId ? (
            <section
              className="nx-agent-limits-sect"
              aria-label="Agent memory limits"
            >
              <div className="nx-agent-limits-head">
                <h3>Memory limits</h3>
                <div
                  className="nx-seg"
                  role="group"
                  aria-label="Memory limit mode"
                >
                  <button
                    type="button"
                    className={`nx-seg-btn${limitMode === "defaults" ? " is-active" : ""}`}
                    aria-pressed={limitMode === "defaults"}
                    disabled={mem.saving || offline}
                    onClick={() => {
                      setLimitError(null);
                      setLimitNotice(null);
                      if (effectiveLimits?.isCustom) {
                        // Keep UI in Custom mode until the save succeeds.
                        void handleSaveAgentLimits("defaults");
                      } else {
                        setLimitMode("defaults");
                      }
                    }}
                  >
                    Defaults
                  </button>
                  <button
                    type="button"
                    className={`nx-seg-btn${limitMode === "custom" ? " is-active" : ""}`}
                    aria-pressed={limitMode === "custom"}
                    disabled={mem.saving || offline}
                    onClick={() => {
                      setLimitMode("custom");
                      setLimitError(null);
                      setLimitNotice(null);
                    }}
                  >
                    Custom
                  </button>
                </div>
              </div>

              {limitMode === "defaults" ? (
                <div className="nx-agent-limits-defaults">
                  <span className="nx-settings-note">
                    Inherited:{" "}
                    <code>
                      {formatLimitPair(
                        inheritedLimits?.memoryHigh,
                        inheritedLimits?.memoryMax,
                      )}
                    </code>{" "}
                    (Slow down at / Stop at)
                  </span>
                  {onEditDefaults ? (
                    <button
                      type="button"
                      className="nx-link-btn"
                      onClick={() => {
                        deliberateHandoffRef.current = true;
                        onEditDefaults();
                      }}
                    >
                      Edit defaults
                    </button>
                  ) : null}
                </div>
              ) : (
                <>
                  <div className="nx-mem-fields">
                    <label
                      className="nx-mem-field"
                      htmlFor={`${idPrefix}-agent-high`}
                    >
                      <span>Slow down at</span>
                      <input
                        id={`${idPrefix}-agent-high`}
                        className="nx-mem-input"
                        type="text"
                        value={customHigh}
                        placeholder={DEFAULT_AGENT_MEMORY_HIGH}
                        disabled={mem.saving || offline}
                        onChange={(e) => {
                          setCustomHigh(e.target.value);
                          setLimitError(null);
                          setLimitNotice(null);
                        }}
                      />
                    </label>
                    <label
                      className="nx-mem-field"
                      htmlFor={`${idPrefix}-agent-max`}
                    >
                      <span>Stop at</span>
                      <input
                        id={`${idPrefix}-agent-max`}
                        className="nx-mem-input"
                        type="text"
                        value={customMax}
                        placeholder={DEFAULT_AGENT_MEMORY_MAX}
                        disabled={mem.saving || offline}
                        onChange={(e) => {
                          setCustomMax(e.target.value);
                          setLimitError(null);
                          setLimitNotice(null);
                        }}
                      />
                    </label>
                  </div>
                  <div className="nx-mem-actions">
                    <button
                      type="button"
                      className="nx-qbtn nx-qbtn-pri"
                      disabled={mem.saving || offline}
                      onClick={() => void handleSaveAgentLimits("custom")}
                    >
                      {mem.saving ? "Saving…" : "Save custom limits"}
                    </button>
                    <span className="nx-settings-note">
                      Applies on {member.name}&apos;s next restart.
                    </span>
                  </div>
                </>
              )}

              {limitError || mem.error ? (
                <p className="nx-sec-err" role="alert">
                  {limitError ?? mem.error}
                </p>
              ) : null}
              {limitNotice ? (
                <p className="nx-settings-note" role="status">
                  {limitNotice}
                </p>
              ) : null}
            </section>
          ) : null}

          {lifecycleError ? (
            <p className="nx-sec-err" role="alert">
              {lifecycleError}
            </p>
          ) : null}

          <div className="nx-agent-modal-acts">
            {activeConfirm ? (
              <div
                className="nx-confirm-inline"
                role="group"
                aria-label={`Confirm restart ${member.name}`}
              >
                <span>Restart {member.name} in the same session?</span>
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
                  onClick={() => void handleConfirmRestart(activeConfirm)}
                >
                  Confirm restart
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="nx-qbtn"
                disabled={!canRestart}
                title={
                  canRestart
                    ? `Restart ${member.name} now`
                    : offline
                      ? "Gateway is offline"
                      : !lifecycleAvail.authorized
                        ? "Operator authorization required to restart agents"
                        : "Agent runtime is not active"
                }
                onClick={() => {
                  setLifecycleError(null);
                  setConfirmState({
                    agentId: member.agentId ?? null,
                    sessionId: member.sessionId ?? null,
                    authority: currentAuthority,
                  });
                }}
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>Restart now</span>
              </button>
            )}
            {lifecycleDisplay ? (
              <span className="nx-tag" title={lifecycleDisplay.detailLabel}>
                {lifecycleDisplay.shortLabel}
              </span>
            ) : null}
          </div>

          <section className="nx-agent-restarts-sect">
            <h3>Restarts</h3>
            {lifecycleSettled ? (
              <div className="nx-hrow">
                <span className="nx-agent-av">
                  <Identicon name={member.name} />
                </span>
                <div className="nx-hrow-mid">
                  <span className="nx-hrow-title">{member.name}</span>
                  <span className="nx-hrow-sub">
                    {formatAgentLifecycleStatus(null, lifecycleSettled)
                      ?.detailLabel ?? "Restart recorded"}
                  </span>
                </div>
              </div>
            ) : (
              <p className="nx-settings-note">
                No restarts recorded in this session.
              </p>
            )}
          </section>
        </div>
      ) : (
        <div
          className="nx-agent-modal-body"
          role="tabpanel"
          data-testid="agent-details-tab"
        >
          <dl className="nx-agent-details-dl">
            <dt>State</dt>
            <dd>{stateLabel}</dd>
            <dt>Harness</dt>
            <dd className="nx-agent-details-harness">
              <HarnessMark kind={harnessKind(member.agent)} />
              <span>{harnessLabel(harnessKind(member.agent))}</span>
            </dd>
            {member.role ? (
              <>
                <dt>Role</dt>
                <dd>{member.role}</dd>
              </>
            ) : null}
            {runtime?.model ? (
              <>
                <dt>Model</dt>
                <dd>
                  <code>{runtime.model}</code>
                </dd>
              </>
            ) : null}
            {member.sessionId ? (
              <>
                <dt>Session</dt>
                <dd>
                  <code>{shortSession(member.sessionId)}</code>
                </dd>
              </>
            ) : null}
          </dl>
          <div className="nx-agent-modal-acts">
            <button
              type="button"
              className="nx-qbtn"
              onClick={() => {
                deliberateHandoffRef.current = true;
                onClose();
                ui.openAgentSession(member.name, {
                  agentId: member.agentId ?? "",
                  sessionId: member.sessionId,
                });
              }}
            >
              Open in main
            </button>
            <button
              type="button"
              className="nx-qbtn"
              data-desktop-rail-action=""
              onClick={() => {
                deliberateHandoffRef.current = true;
                onClose();
                ui.openAgentSessionInRail?.(member.name, {
                  agentId: member.agentId ?? "",
                  sessionId: member.sessionId,
                });
              }}
            >
              Open in right rail
            </button>
          </div>
        </div>
      )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
