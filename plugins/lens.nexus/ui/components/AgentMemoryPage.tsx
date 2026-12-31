// Agent memory page: one agent's memory limits and restarts. Replaces
// the old Details/Memory dialog. Memory in use, today's peak and restart
// history come from the Gateway admin memory route.
import { WorkWord } from "@/ui/design/motion/WorkWord";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Check, SlidersHorizontal } from "lucide-react";
import { Button, Input, Select } from "@/ui/design/primitives/controls";
import { FormField } from "@/ui/design/patterns/forms";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import type { NexusSnapshot } from "../store";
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

type MemorySettings = ReturnType<typeof useAgentMemorySettings>;

/** One agent's memory limits as a form. This page and the profile's Limits
 * dialog both use it, so the same values load, validate and save. */
export function useMemoryLimitForm(ui: NexusUi, snapshot: NexusSnapshot, mem: MemorySettings, member: NexusMember) {
  const [limitMode, setLimitMode] = useState<"defaults" | "custom">("defaults");
  const [customHigh, setCustomHigh] = useState(DEFAULT_AGENT_MEMORY_HIGH);
  const [customMax, setCustomMax] = useState(DEFAULT_AGENT_MEMORY_MAX);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [limitNotice, setLimitNotice] = useState<string | null>(null);
  const currentAuthority = captureMemoryAuthority(snapshot);
  const authorityKey = JSON.stringify([
    currentAuthority.gatewayUrl,
    currentAuthority.sourceGeneration,
    currentAuthority.localOperatorName,
  ]);
  const agentId = member.agentId ?? null;
  const inheritedLimits = mem.settings
    ? resolveEffectiveMemoryLimits(mem.settings, harnessKind(member.agent), null)
    : null;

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

  async function save(): Promise<boolean> {
    if (!mem.settings || !agentId) return false;
    const liveAuthority = captureMemoryAuthority(ui.store.getSnapshot());
    if (
      !mem.settingsAuthority ||
      !sameMemoryAuthority(mem.settingsAuthority, currentAuthority) ||
      !sameMemoryAuthority(currentAuthority, liveAuthority)
    ) {
      setLimitError("Gateway connection changed — review settings before saving again.");
      return false;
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
        return false;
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
    if (saved) {
      setLimitNotice(
        limitMode === "defaults"
          ? "Using workspace defaults. Applies on next restart."
          : "Limits saved. Applies on next restart.",
      );
      return true;
    }
    return false;
  }

  const custom = limitMode === "custom";
  const shownHigh = custom ? customHigh : (inheritedLimits?.memoryHigh ?? "");
  const shownMax = custom ? customMax : (inheritedLimits?.memoryMax ?? "");
  const disabled = mem.saving || Boolean(snapshot.gatewayOffline) || !mem.settings || !agentId;

  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setLimitError(null);
    setLimitNotice(null);
  };
  return {
    limitMode,
    custom,
    shownHigh,
    shownMax,
    disabled,
    save,
    saving: mem.saving,
    error: limitError ?? mem.error,
    notice: limitNotice,
    unavailable: mem.unavailable,
    setMode: edit(setLimitMode),
    setHigh: edit((gb: string) => setCustomHigh(fromGbField(gb, "G"))),
    setMax: edit((gb: string) => setCustomMax(fromGbField(gb, "G"))),
  };
}

export type MemoryLimitForm = ReturnType<typeof useMemoryLimitForm>;

export function MemoryLimitFields({ form, name }: { form: MemoryLimitForm; name: string }) {
  return (
    <>
      <FormField label="Limit mode">
        <Select
          value={form.limitMode}
          disabled={form.disabled}
          onChange={(e) => form.setMode(e.currentTarget.value as "defaults" | "custom")}
        >
          <option value="custom">Custom</option>
          <option value="defaults">Use workspace defaults</option>
        </Select>
      </FormField>
      <FormField label="Slow down at · GB">
        <Input
          value={toGbField(form.shownHigh)}
          disabled={form.disabled || !form.custom}
          onChange={(e) => form.setHigh(e.currentTarget.value)}
        />
      </FormField>
      <FormField label="Stop at · GB">
        <Input
          value={toGbField(form.shownMax)}
          disabled={form.disabled || !form.custom}
          onChange={(e) => form.setMax(e.currentTarget.value)}
        />
      </FormField>
      <p className="nx-panel-note">
        {form.custom ? `Only ${name}’s runtime follows these limits.` : `${name} follows the workspace defaults.`}
      </p>
      {form.error ? (
        <p className="nx-form-error" role="alert">
          {form.error}
        </p>
      ) : null}
      {form.notice ? (
        <p className="nx-panel-note" role="status">
          {form.notice}
        </p>
      ) : null}
      {form.unavailable ? (
        <p className="nx-panel-note">Memory limit settings are not available on this Gateway.</p>
      ) : null}
    </>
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
  const [restartOpen, setRestartOpen] = useState(false);

  const offline = life.offline;
  const gatewayUrl = captureMemoryAuthority(snapshot).gatewayUrl;
  const agentId = member.agentId ?? null;
  const harness = harnessKind(member.agent);
  const effectiveLimits = mem.settings
    ? resolveEffectiveMemoryLimits(mem.settings, harness, agentId)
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

  const limits = useMemoryLimitForm(ui, snapshot, mem, member);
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
          <MemoryLimitFields form={limits} name={member.name} />
          <div className="nx-page-actions">
            <Button
              variant="outline"
              disabled={!life.canRestart}
              onClick={() => setRestartOpen(true)}
            >
              Restart now
            </Button>
            <Button variant="primary" disabled={limits.disabled} onClick={() => void limits.save()}>
              <Check size={15} aria-hidden="true" />
              <WorkWord busy={mem.saving} failed={limits.error} words={["Save limits", "Saving…", "Saved"]} />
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
