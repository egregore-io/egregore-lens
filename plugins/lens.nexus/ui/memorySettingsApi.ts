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

const GO_MEMLIMIT_PATTERN = /^(?:off|[1-9]\d*(?:B|KiB|MiB|GiB|TiB)?)$/;

/**
 * Validate and normalize a value for Go's `GOMEMLIMIT` environment variable
 * (`runtime/debug.SetMemoryLimit` / `src/runtime/mgcpacer.go:parseByteCount`).
 *
 * Go accepts ONLY exact `"off"` or an integer byte count optionally suffixed
 * with binary units `B`, `KiB`, `MiB`, `GiB`, `TiB` (case-sensitive).
 * Systemd-only units (`2G`, `1500M`), decimal fractions (`1.5GiB`), and
 * `"infinity"` terminate Go startup with a malformed `GOMEMLIMIT` fatal error.
 */
export function parseGoMemoryLimit(
  raw: string | null | undefined,
): { ok: true; normalized: string; bytes: number | null } | { ok: false; error: string } {
  if (raw == null || !raw.trim()) {
    return {
      ok: false,
      error: 'Enter a Go memory cap such as 1500MiB, 2GiB, or "off".',
    };
  }
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === "off") {
    return { ok: true, normalized: "off", bytes: null };
  }
  if (trimmed.toLowerCase() === "infinity") {
    return {
      ok: false,
      error: 'Use "off" instead of "infinity" to disable the Antigravity memory cap.',
    };
  }
  const match = /^(\d+(?:\.\d{1,3})?)(B|KiB|MiB|GiB|TiB|K|M|G|T)?$/i.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: `Invalid Antigravity memory cap "${trimmed}" (use e.g. 1500MiB, 2GiB, or off).`,
    };
  }
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: "Antigravity memory cap must be greater than zero." };
  }
  const rawUnit = (match[2] ?? "").toLowerCase();
  const mult =
    rawUnit === "" || rawUnit === "b"
      ? 1
      : rawUnit === "k" || rawUnit === "kib"
        ? 1024
        : rawUnit === "m" || rawUnit === "mib"
          ? 1024 ** 2
          : rawUnit === "g" || rawUnit === "gib"
            ? 1024 ** 3
            : rawUnit === "t" || rawUnit === "tib"
              ? 1024 ** 4
              : 0;
  if (!mult) {
    return { ok: false, error: `Unsupported Go memory unit "${match[2] ?? ""}".` };
  }
  const bytes = Math.round(num * mult);
  if (!Number.isSafeInteger(bytes) || bytes < MIN_FINITE_MEMORY_BYTES) {
    return { ok: false, error: "Antigravity memory cap must be at least 16MiB." };
  }
  let normalized: string;
  if (bytes % 1024 ** 4 === 0) {
    normalized = `${bytes / 1024 ** 4}TiB`;
  } else if (bytes % 1024 ** 3 === 0) {
    normalized = `${bytes / 1024 ** 3}GiB`;
  } else if (bytes % 1024 ** 2 === 0) {
    normalized = `${bytes / 1024 ** 2}MiB`;
  } else if (bytes % 1024 === 0) {
    normalized = `${bytes / 1024}KiB`;
  } else {
    normalized = `${bytes}B`;
  }
  if (!GO_MEMLIMIT_PATTERN.test(normalized)) {
    return {
      ok: false,
      error: `Could not normalize "${trimmed}" to a valid GOMEMLIMIT value.`,
    };
  }
  return { ok: true, normalized, bytes };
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

type LoadedMemorySettings = {
  authority: AgentMemoryAuthority;
  settings: AgentMemorySettingsResponse;
};

export function useAgentMemorySettings(ui: NexusUi, snapshot: NexusSnapshot, enabled = true) {
  const authority = captureMemoryAuthority(snapshot);
  const authorityKey = JSON.stringify([
    authority.gatewayUrl,
    authority.sourceGeneration,
    authority.localOperatorName,
  ]);
  const [loaded, setLoaded] = useState<LoadedMemorySettings | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorState, setErrorState] = useState<{
    authority: AgentMemoryAuthority;
    message: string;
  } | null>(null);
  const [unavailableAuthority, setUnavailableAuthority] =
    useState<AgentMemoryAuthority | null>(null);
  const authorityRef = useRef(authority);
  authorityRef.current = authority;
  const loadedRef = useRef<LoadedMemorySettings | null>(loaded);
  loadedRef.current = loaded;
  const epochRef = useRef(0);

  // Synchronous authority fence: NEVER expose a previous Gateway's loaded
  // document, error, or unavailable flag while the new Gateway is loading or failed.
  const settings =
    loaded && sameMemoryAuthority(loaded.authority, authority)
      ? loaded.settings
      : null;
  const settingsAuthority =
    loaded && sameMemoryAuthority(loaded.authority, authority)
      ? loaded.authority
      : null;
  const error =
    errorState && sameMemoryAuthority(errorState.authority, authority)
      ? errorState.message
      : null;
  const unavailable = Boolean(
    unavailableAuthority && sameMemoryAuthority(unavailableAuthority, authority),
  );

  const refresh = useCallback(async () => {
    const captured = authorityRef.current;
    const reqEpoch = ++epochRef.current;
    // Immediately retire any previous authority's loaded settings before starting GET.
    if (loadedRef.current && !sameMemoryAuthority(loadedRef.current.authority, captured)) {
      loadedRef.current = null;
      setLoaded(null);
    }
    setErrorState(null);
    setUnavailableAuthority(null);
    if (!captured.gatewayUrl) {
      loadedRef.current = null;
      setLoaded(null);
      setLoading(false);
      return;
    }
    setLoading(true);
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
        const nextLoaded = { authority: captured, settings: result };
        loadedRef.current = nextLoaded;
        setLoaded(nextLoaded);
        setUnavailableAuthority(null);
      } else {
        loadedRef.current = null;
        setLoaded(null);
        setUnavailableAuthority(captured);
      }
    } catch (err) {
      if (reqEpoch !== epochRef.current) return;
      if (!sameMemoryAuthority(captured, authorityRef.current)) return;
      loadedRef.current = null;
      setLoaded(null);
      const msg = err instanceof Error ? err.message : String(err);
      if (/404|not found|unknown command|unrecognized/i.test(msg)) {
        setUnavailableAuthority(captured);
        setErrorState(null);
      } else {
        setErrorState({ authority: captured, message: msg });
      }
    } finally {
      if (reqEpoch === epochRef.current) {
        setLoading(false);
      }
    }
  }, [ui.ctx.backend]);

  useEffect(() => {
    if (enabled) void refresh();
  }, [authorityKey, refresh, enabled]);

  const save = useCallback(
    async (
      update: AgentMemorySettingsUpdate,
      capturedAtIntent: AgentMemoryAuthority,
    ): Promise<AgentMemorySettingsResponse | null> => {
      const liveAuthority = captureMemoryAuthority(ui.store.getSnapshot());
      const currentLoaded = loadedRef.current;
      if (
        !capturedAtIntent.gatewayUrl ||
        !currentLoaded ||
        !sameMemoryAuthority(currentLoaded.authority, capturedAtIntent) ||
        !sameMemoryAuthority(capturedAtIntent, authorityRef.current) ||
        !sameMemoryAuthority(capturedAtIntent, liveAuthority)
      ) {
        setErrorState({
          authority: liveAuthority,
          message: "Gateway connection changed — review settings before saving again.",
        });
        return null;
      }
      setSaving(true);
      setErrorState(null);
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
        if (
          !sameMemoryAuthority(capturedAtIntent, authorityRef.current) ||
          !sameMemoryAuthority(
            capturedAtIntent,
            captureMemoryAuthority(ui.store.getSnapshot()),
          )
        ) {
          return null;
        }
        if (isSettingsResponse(result)) {
          const nextLoaded = { authority: capturedAtIntent, settings: result };
          loadedRef.current = nextLoaded;
          setLoaded(nextLoaded);
          return result;
        }
        return null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (sameMemoryAuthority(capturedAtIntent, authorityRef.current)) {
          setErrorState({ authority: capturedAtIntent, message: msg });
        }
        return null;
      } finally {
        setSaving(false);
      }
    },
    [ui.ctx.backend, ui.store],
  );

  return {
    settings,
    settingsAuthority,
    loading,
    saving,
    error,
    unavailable,
    authority,
    refresh,
    save,
  };
}

/** A limit as the v5 "· GB" fields show it: "4G" reads "4"; any other
 * unit (1500MiB, off) is shown as written. */
export function toGbField(raw: string | null | undefined): string {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(?:G|GB|GiB)\s*$/i.exec(raw ?? "");
  return match ? match[1] : (raw ?? "");
}

/** The stored limit for a "· GB" field: a bare number gains the unit. */
export function fromGbField(value: string, unit: "G" | "GiB"): string {
  const trimmed = value.trim();
  return /^\d+(?:\.\d+)?$/.test(trimmed) ? `${trimmed}${unit}` : value;
}
