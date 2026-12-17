// v5 Agent memory page: one agent's memory limits and restarts. Replaces
// the old Details/Memory dialog. Memory in use, today's peak and restart
// history come from the Gateway admin memory route (T-1526).
import { useEffect, useState, useSyncExternalStore } from "react";
import { Check, SlidersHorizontal } from "lucide-react";
import { Button, Input, Select } from "@/ui/design/primitives/controls";
import { FormField } from "@/ui/design/patterns/forms";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { harnessKind, type NexusMember } from "../model";
import {
  agentLifecycleTargetKey,
  formatAgentLifecycleStatus,
  type AgentLifecycleOperation,
} from "../agentLifecycle";
import {
  captureMemoryAuthority,
  DEFAULT_AGENT_MEMORY_HIGH,
  DEFAULT_AGENT_MEMORY_MAX,
  fromGbField,
  resolveEffectiveMemoryLimits,
  sameMemoryAuthority,
  toGbField,
  useAgentMemorySettings,
  validateMemoryLimitPair,
} from "../memorySettingsApi";
import { HarnessMark } from "./HarnessMark";
import { GatewayOfflineMark } from "./StatusBanner";
import { memberFromParams } from "./NexusDirectory";
import { RestartAgentDialog, useMemberLifecycle } from "./DetailPages";
import { bytesLabel, readingFor, restartText, restartWhen, useAdminMemory } from "./AdminMemory";
import {
  DetailPage,
  KeyValueRow,
  PageHeader,
  Panel,
  StatePanel,
  StatusPill,
  agentStatus,
} from "./kit";

/** "6G" reads "6 GB"; other units stay as written. */
export function gbLabel(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  const gb = toGbField(raw);
  return gb === raw ? raw : `${gb} GB`;
}

const EMPTY_LIFECYCLE_OPS: ReadonlyMap<string, AgentLifecycleOperation> = new Map();
const NOOP_LIFECYCLE_SUB = () => () => {};

export function AgentMemoryView({
  ui,
  params,
}: {
  ui: NexusUi;
  params: Record<string, unknown>;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const member = memberFromParams(snapshot, params);
  return (
    <DetailPage data-testid="nexus-agent-memory">
      {snapshot.gatewayOffline && (
        <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
      )}
      {member ? (
        <AgentMemory ui={ui} member={member} />
      ) : (
        <StatePanel
          tone={snapshot.loading ? "loading" : "empty"}
          title={snapshot.loading ? "Loading agent…" : "Agent unavailable"}
          body={
            snapshot.loading
              ? undefined
              : "This session is no longer available. Select the agent again."
          }
        />
      )}
    </DetailPage>
  );
}

function AgentMemory({ ui, member }: { ui: NexusUi; member: NexusMember }) {
  const snapshot = useNexusSnapshot(ui.store);
  const mem = useAgentMemorySettings(ui, snapshot);
  const life = useMemberLifecycle(ui, member);
  const lifecycleOps = useSyncExternalStore(
    ui.subscribeAgentLifecycle ?? NOOP_LIFECYCLE_SUB,
    ui.getAgentLifecycleSnapshot ?? (() => EMPTY_LIFECYCLE_OPS),
    () => EMPTY_LIFECYCLE_OPS,
  );
  const [limitMode, setLimitMode] = useState<"defaults" | "custom">("defaults");
  const [customHigh, setCustomHigh] = useState(DEFAULT_AGENT_MEMORY_HIGH);
  const [customMax, setCustomMax] = useState(DEFAULT_AGENT_MEMORY_MAX);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [limitNotice, setLimitNotice] = useState<string | null>(null);
  const [restartOpen, setRestartOpen] = useState(false);

  const offline = life.offline;
  const currentAuthority = captureMemoryAuthority(snapshot);
  const authorityKey = JSON.stringify([
    currentAuthority.gatewayUrl,
    currentAuthority.sourceGeneration,
    currentAuthority.localOperatorName,
  ]);
  const gatewayUrl = currentAuthority.gatewayUrl;
  const agentId = member.agentId ?? null;
  const harness = harnessKind(member.agent);
  const effectiveLimits = mem.settings
    ? resolveEffectiveMemoryLimits(mem.settings, harness, agentId)
    : null;
  const inheritedLimits = mem.settings
    ? resolveEffectiveMemoryLimits(mem.settings, harness, null)
    : null;
  const activeOp =
    gatewayUrl && member.agentId && member.sessionId
      ? (lifecycleOps.get(
          agentLifecycleTargetKey(gatewayUrl, member.agentId, member.sessionId),
        ) ?? null)
      : null;
  const settled =
    gatewayUrl && member.agentId && member.sessionId
      ? (ui.agentLifecycle?.getSettledResult(gatewayUrl, member.agentId, member.sessionId) ??
        null)
      : null;
  const lifecycleDisplay = formatAgentLifecycleStatus(activeOp, settled);
  const status = agentStatus(member.presence, offline);
  const usage = useAdminMemory(ui, agentId);
  const reading = readingFor(usage, agentId);
  const inUse = bytesLabel(reading?.currentBytes);
  const peak = bytesLabel(reading?.peakBytes);
  const restarts = usage ? usage.restarts.filter((r) => r.agentId === agentId) : [];

  useEffect(() => {
    if (!mem.settings) return;
    const agentOv = agentId ? mem.settings.agents[agentId] : undefined;
    const hasCustom = Boolean(agentOv && (agentOv.memoryHigh?.trim() || agentOv.memoryMax?.trim()));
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

  async function save() {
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
    const existing = nextAgents[agentId];
    if (limitMode === "defaults") {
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
      nextAgents[agentId] = {
        ...(existing?.env ? { env: existing.env } : {}),
        memoryHigh: checked.memoryHigh,
        memoryMax: checked.memoryMax,
      };
    }
    const saved = await mem.save(
      { global: mem.settings.global, harnesses: mem.settings.harnesses, agents: nextAgents },
      liveAuthority,
    );
    if (saved)
      setLimitNotice(
        limitMode === "defaults"
          ? "Using workspace defaults. Applies on next restart."
          : "Limits saved. Applies on next restart.",
      );
  }

  const custom = limitMode === "custom";
  const shownHigh = custom ? customHigh : (inheritedLimits?.memoryHigh ?? "");
  const shownMax = custom ? customMax : (inheritedLimits?.memoryMax ?? "");
  const disabled = mem.saving || offline || !mem.settings || !agentId;

  return (
    <>
      <PageHeader
        title="Memory & restarts"
        subtitle={`${member.name} · This session`}
        actions={
          <Button
            variant="outline"
            onClick={() =>
              ui.ctx.nav.openSettings?.("settings", "memory") || ui.ctx.nav.openSurface(
                "nexus",
                { view: "settings", section: "memory" },
                { title: "Nexus" },
              )
            }
          >
            <SlidersHorizontal size={15} aria-hidden="true" />
            Workspace defaults
          </Button>
        }
      />
      <div className="nx-grid2">
        <div className="nx-stack">
          <Panel title="Memory in use">
            {inUse ? (
              <div className="nx-reading nx-reading-live" role="status" data-testid="nexus-agent-memory-reading">
                <strong>{inUse}</strong>
              </div>
            ) : (
              <div className="nx-reading" role="status">
                <strong>No reading</strong>
                <small>Memory readings are not available yet.</small>
              </div>
            )}
            {peak ? <KeyValueRow label="Peak today">{peak}</KeyValueRow> : null}
            <KeyValueRow label="State">
              <StatusPill tone={status.tone}>{status.label}</StatusPill>
            </KeyValueRow>
            <KeyValueRow label="Harness">
              <HarnessMark harness={member.agent} size={17} />
            </KeyValueRow>
          </Panel>
          <Panel title="Restarts">
            {restarts.length ? (
              <ol className="nx-timeline" data-testid="nexus-agent-memory-restarts">
                {restarts.map((r) => (
                  <li key={`${r.at}:${r.reason}`}>
                    <small>{restartWhen(r.at)}</small>
                    <span>{restartText(r)}</span>
                  </li>
                ))}
              </ol>
            ) : usage ? (
              <p className="nx-panel-note">No restarts in the last 7 days.</p>
            ) : settled || lifecycleDisplay ? (
              <ol className="nx-timeline">
                <li>
                  <small>This session</small>
                  <span>{lifecycleDisplay?.detailLabel ?? "Restart recorded"}</span>
                </li>
              </ol>
            ) : (
              <StatePanel
                tone="unavailable"
                title="No restart history yet"
                body="Restart history is not available yet."
              />
            )}
          </Panel>
        </div>
        <Panel title="Memory limits" className="nx-form-panel">
          <FormField label="Limit mode">
            <Select
              value={limitMode}
              disabled={disabled}
              onChange={(e) => {
                setLimitMode(e.currentTarget.value as "defaults" | "custom");
                setLimitError(null);
                setLimitNotice(null);
              }}
            >
              <option value="custom">Custom</option>
              <option value="defaults">Use workspace defaults</option>
            </Select>
          </FormField>
          <FormField label="Slow down at · GB">
            <Input
              value={toGbField(shownHigh)}
              disabled={disabled || !custom}
              onChange={(e) => {
                setCustomHigh(fromGbField(e.currentTarget.value, "G"));
                setLimitError(null);
                setLimitNotice(null);
              }}
            />
          </FormField>
          <FormField label="Stop at · GB">
            <Input
              value={toGbField(shownMax)}
              disabled={disabled || !custom}
              onChange={(e) => {
                setCustomMax(fromGbField(e.currentTarget.value, "G"));
                setLimitError(null);
                setLimitNotice(null);
              }}
            />
          </FormField>
          <p className="nx-panel-note">
            {custom
              ? `Only ${member.name}’s runtime follows these limits.`
              : `${member.name} follows the workspace defaults.`}
          </p>
          {limitError || mem.error ? (
            <p className="nx-form-error" role="alert">
              {limitError ?? mem.error}
            </p>
          ) : null}
          {limitNotice ? (
            <p className="nx-panel-note" role="status">
              {limitNotice}
            </p>
          ) : null}
          {mem.unavailable ? (
            <p className="nx-panel-note">Memory limit settings are not available on this Gateway.</p>
          ) : null}
          <div className="nx-page-actions">
            <Button
              variant="outline"
              disabled={!life.canRestart}
              onClick={() => setRestartOpen(true)}
            >
              Restart now
            </Button>
            <Button variant="primary" disabled={disabled} onClick={() => void save()}>
              <Check size={15} aria-hidden="true" />
              {mem.saving ? "Saving…" : "Save limits"}
            </Button>
            {lifecycleDisplay ? (
              <StatusPill title={lifecycleDisplay.detailLabel}>
                {lifecycleDisplay.shortLabel}
              </StatusPill>
            ) : null}
          </div>
        </Panel>
      </div>
      {restartOpen ? (
        <RestartAgentDialog
          ui={ui}
          member={member}
          limitLabel={gbLabel(effectiveLimits?.memoryMax)}
          onClose={() => setRestartOpen(false)}
        />
      ) : null}
    </>
  );
}
