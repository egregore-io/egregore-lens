// T-661 per-agent and per-harness memory limits (`GET/PUT /api/v1/admin/settings/agent-memory`).
// Contract: Nexus 9b3a82a2 (docs/rest-api.md § Agent memory settings, core/crates/nexus-common/src/agent_memory.rs).
// Effective precedence: global < harnesses.<harness> < agents.<agentId>, with cross-layer clamp memoryHigh <= memoryMax.
// Application policy: `next_natural_restart` (saving never kills live agents; changes apply on next launch/restart).

import { useCallback, useEffect, useRef, useState } from "react";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

export type MemoryProfileOverride = {
  memoryHigh?: string | null;
  memoryMax?: string | null;
  env?: Record<string, string>;
};

export type GlobalMemorySettings = {
  memoryHigh: string | null;
  memoryMax: string | null;
};

export type AgentMemoryDefaults = {
  memoryHigh: string;
  memoryMax: string;
  harnesses: Record<string, MemoryProfileOverride>;
};

export type AgentMemorySettingsResponse = {
  defaults: AgentMemoryDefaults;
  global: GlobalMemorySettings;
  harnesses: Record<string, MemoryProfileOverride>;
  agents: Record<string, MemoryProfileOverride>;
  applyPolicy: string;
};

export type AgentMemorySettingsUpdate = {
  global: GlobalMemorySettings;
  harnesses: Record<string, MemoryProfileOverride>;
  agents: Record<string, MemoryProfileOverride>;
};

export const MIN_FINITE_MEMORY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_AGENT_MEMORY_HIGH = "2G";
export const DEFAULT_AGENT_MEMORY_MAX = "3G";
export const DEFAULT_AGY_GOMEMLIMIT = "1500MiB";
export const DEFAULT_AGY_GOGC = "50";

const UNIT_MULTIPLIERS: Record<string, number> = {
  "": 1,
  K: 1024,
  KiB: 1024,
  M: 1024 ** 2,
  MiB: 1024 ** 2,
  G: 1024 ** 3,
  GiB: 1024 ** 3,
  T: 1024 ** 4,
  TiB: 1024 ** 4,
};

/**
 * Parse a T-661 memory limit value into bytes (`Infinity` for `"infinity"`),
 * or return an error string if invalid. Mirrors `parse_systemd_memory_bytes`
 * in Nexus `core/crates/nexus-common/src/agent_memory.rs`.
 */
export function parseMemoryLimitBytes(
  raw: string | null | undefined,
): { ok: true; bytes: number | null; normalized: string | null } | { ok: false; error: string } {
  if (raw == null) return { ok: true, bytes: null, normalized: null };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, bytes: null, normalized: null };
  if (trimmed.toLowerCase() === "infinity") {
    return { ok: true, bytes: Number.POSITIVE_INFINITY, normalized: "infinity" };
  }
  const match = /^(\d+(?:\.\d{1,3})?)(KiB|MiB|GiB|TiB|K|M|G|T)?$/i.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: `Invalid memory size "${trimmed}" (use e.g. 2G, 1500MiB, or infinity).`,
    };
  }
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: `Memory size must be greater than zero.` };
  }
  const rawUnit = match[2] ?? "";
  const canonicalUnit =
    rawUnit.length === 0
      ? ""
      : rawUnit.length === 1
        ? rawUnit.toUpperCase()
        : rawUnit[0]!.toUpperCase() + "iB";
  const mult = UNIT_MULTIPLIERS[canonicalUnit];
  if (!mult) {
    return { ok: false, error: `Unsupported unit "${rawUnit}".` };
  }
  const bytes = Math.round(num * mult);
  if (bytes < MIN_FINITE_MEMORY_BYTES) {
    return { ok: false, error: `Memory limit must be at least 16M.` };
  }
  return {
    ok: true,
    bytes,
    normalized: `${match[1]}${canonicalUnit}`,
  };
}

export function validateMemoryLimitPair(
  memoryHigh: string | null | undefined,
  memoryMax: string | null | undefined,
): { ok: true; memoryHigh: string | null; memoryMax: string | null } | { ok: false; error: string } {
  const high = parseMemoryLimitBytes(memoryHigh);
  if (!high.ok) return { ok: false, error: `Slow down at: ${high.error}` };
  const max = parseMemoryLimitBytes(memoryMax);
  if (!max.ok) return { ok: false, error: `Stop at: ${max.error}` };
  if (
    high.bytes !== null &&
    max.bytes !== null &&
    high.bytes > max.bytes
  ) {
    return {
      ok: false,
      error: "Slow down at cannot exceed Stop at.",
    };
  }
  return {
    ok: true,
    memoryHigh: high.normalized,
    memoryMax: max.normalized,
  };
}

export type ResolvedEffectiveMemory = {
  memoryHigh: string | null;
  memoryMax: string | null;
  isCustom: boolean;
  source: "agent" | "harness" | "global";
};

export function resolveEffectiveMemoryLimits(
  settings: AgentMemorySettingsResponse | null,
  harness: string | null | undefined,
  agentId: string | null | undefined,
): ResolvedEffectiveMemory {
  if (!settings) {
    return {
      memoryHigh: null,
      memoryMax: null,
      isCustom: false,
      source: "global",
    };
  }
  const agentOv = agentId ? settings.agents[agentId] : undefined;
  const harnessKey = harness?.trim().toLowerCase() ?? "";
  const harnessOv = harnessKey ? settings.harnesses[harnessKey] : undefined;

  const hasAgentLimit = Boolean(
    agentOv && (agentOv.memoryHigh?.trim() || agentOv.memoryMax?.trim()),
  );
  const hasHarnessLimit = Boolean(
    harnessOv && (harnessOv.memoryHigh?.trim() || harnessOv.memoryMax?.trim()),
  );

  let memoryHigh =
    agentOv?.memoryHigh ?? harnessOv?.memoryHigh ?? settings.global.memoryHigh ?? null;
  const memoryMax =
    agentOv?.memoryMax ?? harnessOv?.memoryMax ?? settings.global.memoryMax ?? null;

  // Cross-layer clamp mirroring Nexus agent_memory.rs: never let effective high > max.
  const highParsed = parseMemoryLimitBytes(memoryHigh);
  const maxParsed = parseMemoryLimitBytes(memoryMax);
  if (
    highParsed.ok &&
    maxParsed.ok &&
    highParsed.bytes !== null &&
    maxParsed.bytes !== null &&
    highParsed.bytes > maxParsed.bytes
  ) {
    memoryHigh = memoryMax;
  }

  return {
    memoryHigh,
    memoryMax,
    isCustom: hasAgentLimit,
    source: hasAgentLimit ? "agent" : hasHarnessLimit ? "harness" : "global",
  };
}

export function formatLimitPair(
  memoryHigh: string | null | undefined,
  memoryMax: string | null | undefined,
): string {
  const h = memoryHigh?.trim() || "—";
  const m = memoryMax?.trim() || "—";
  if (h === "—" && m === "—") return "No limit";
  return `${h} / ${m}`;
}

export type AgentMemoryAuthority = {
  gatewayUrl: string | null;
  sourceGeneration: string | null;
  localOperatorName: string | null;
};

export function captureMemoryAuthority(
  snapshot: NexusSnapshot,
): AgentMemoryAuthority {
  const connected = snapshot.status?.connected === true && !snapshot.gatewayOffline;
  return {
    gatewayUrl: connected ? snapshot.status?.gatewayUrl?.trim() || null : null,
    sourceGeneration: snapshot.status?.sourceGeneration ?? null,
    localOperatorName: snapshot.status?.localOperatorName ?? null,
  };
}

export function sameMemoryAuthority(
  a: AgentMemoryAuthority | null,
  b: AgentMemoryAuthority | null,
): boolean {
  if (!a || !b) return false;
  return (
    a.gatewayUrl === b.gatewayUrl &&
    a.sourceGeneration === b.sourceGeneration &&
    a.localOperatorName === b.localOperatorName
  );
}

function isSettingsResponse(value: unknown): value is AgentMemorySettingsResponse {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return Boolean(
    rec.global &&
      typeof rec.global === "object" &&
      rec.defaults &&
      typeof rec.defaults === "object" &&
      rec.harnesses &&
      typeof rec.harnesses === "object" &&
      rec.agents &&
      typeof rec.agents === "object",
  );
}

export function useAgentMemorySettings(ui: NexusUi, snapshot: NexusSnapshot) {
  const authority = captureMemoryAuthority(snapshot);
  const authorityKey = JSON.stringify([
    authority.gatewayUrl,
    authority.sourceGeneration,
    authority.localOperatorName,
  ]);
  const [settings, setSettings] = useState<AgentMemorySettingsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const authorityRef = useRef(authority);
  authorityRef.current = authority;
  const epochRef = useRef(0);

  const refresh = useCallback(async () => {
    const captured = authorityRef.current;
    const reqEpoch = ++epochRef.current;
    if (!captured.gatewayUrl) {
      setSettings(null);
      setLoading(false);
      setError(null);
      setUnavailable(false);
      return;
    }
    setLoading(true);
    setError(null);
    setUnavailable(false);
    try {
      const result = await ui.ctx.backend.invoke<AgentMemorySettingsResponse>(
        "agent_memory_settings_get",
        {
          expectedGatewayUrl: captured.gatewayUrl,
          ...(captured.sourceGeneration
            ? { expectedSourceGeneration: captured.sourceGeneration }
            : {}),
        },
      );
      if (reqEpoch !== epochRef.current) return;
      if (!sameMemoryAuthority(captured, authorityRef.current)) return;
      if (isSettingsResponse(result)) {
        setSettings(result);
        setUnavailable(false);
      } else {
        setSettings(null);
        setUnavailable(true);
      }
    } catch (err) {
      if (reqEpoch !== epochRef.current) return;
      if (!sameMemoryAuthority(captured, authorityRef.current)) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/404|not found|unknown command|unrecognized/i.test(msg)) {
        setSettings(null);
        setUnavailable(true);
        setError(null);
      } else {
        setError(msg);
      }
    } finally {
      if (reqEpoch === epochRef.current) {
        setLoading(false);
      }
    }
  }, [ui.ctx.backend]);

  useEffect(() => {
    void refresh();
  }, [authorityKey, refresh]);

  const save = useCallback(
    async (
      update: AgentMemorySettingsUpdate,
      capturedAtIntent: AgentMemoryAuthority,
    ): Promise<AgentMemorySettingsResponse | null> => {
      if (
        !capturedAtIntent.gatewayUrl ||
        !sameMemoryAuthority(capturedAtIntent, authorityRef.current)
      ) {
        setError("Gateway connection changed — review settings before saving again.");
        return null;
      }
      setSaving(true);
      setError(null);
      try {
        const result = await ui.ctx.backend.invoke<AgentMemorySettingsResponse>(
          "agent_memory_settings_set",
          {
            expectedGatewayUrl: capturedAtIntent.gatewayUrl,
            ...(capturedAtIntent.sourceGeneration
              ? { expectedSourceGeneration: capturedAtIntent.sourceGeneration }
              : {}),
            global: update.global,
            harnesses: update.harnesses,
            agents: update.agents,
          },
        );
        if (!sameMemoryAuthority(capturedAtIntent, authorityRef.current)) {
          return null;
        }
        if (isSettingsResponse(result)) {
          setSettings(result);
          return result;
        }
        return null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        return null;
      } finally {
        setSaving(false);
      }
    },
    [ui.ctx.backend],
  );

  return {
    settings,
    loading,
    saving,
    error,
    unavailable,
    authority,
    refresh,
    save,
  };
}
