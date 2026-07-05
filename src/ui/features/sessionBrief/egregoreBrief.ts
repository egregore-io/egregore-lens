import { useEffect, useState } from "react";
import type { SessionDetailsResult } from "@/ports";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import type {
  SessionBriefContract,
  SessionBriefDetailCard,
} from "./contract";

// Kernel (egregore) lane filler for the shared session brief — REAL fields
// from get_session_details only. Context numbers render solely when the meta
// reports them; the old requests×1600 estimate was invented telemetry and is
// gone (wire rule: unreported beats plausible).

export function useEgregoreSessionDetails(sessionId: string | null | undefined): {
  details: SessionDetailsResult | null;
  directory: string | null;
  meta: Record<string, unknown> | null;
} {
  const { activeSessionMeta, getSessionDetails } = useSessionChromePort();
  const sessionDirectory = sessionId
    ? `~/.local/share/egregore-lens/sessions/${sessionId}`
    : null;
  const fallbackMeta = activeSessionMeta
    ? ({ ...activeSessionMeta } as Record<string, unknown>)
    : null;
  const fallback: SessionDetailsResult | null = fallbackMeta
    ? {
        session_id: sessionId ?? null,
        directory: sessionDirectory,
        exists: false,
        meta: fallbackMeta,
      }
    : null;

  const [details, setDetails] = useState<SessionDetailsResult | null>(fallback);

  useEffect(() => {
    let cancelled = false;
    setDetails(fallback);
    getSessionDetails(sessionId)
      .then((loaded) => {
        if (cancelled) return;
        setDetails({
          ...loaded,
          meta:
            loaded.meta && Object.keys(loaded.meta).length > 0
              ? loaded.meta
              : fallbackMeta,
        });
      })
      .catch(() => {
        if (!cancelled) setDetails(fallback);
      });
    return () => {
      cancelled = true;
    };
    // Fallback meta refreshes with the session id — mirroring the previous
    // SessionDetailsModal effect binding.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const meta =
    details?.meta && Object.keys(details.meta).length > 0
      ? details.meta
      : fallbackMeta;
  return {
    details,
    directory: details?.directory ?? sessionDirectory,
    meta,
  };
}

export function buildEgregoreBriefContract({
  directory,
  meta,
  rawRequestCount,
  sessionId,
}: {
  directory: string | null;
  meta: Record<string, unknown> | null;
  rawRequestCount: number | null | undefined;
  sessionId: string | null | undefined;
}): SessionBriefContract {
  const currentCycle = numberFromMeta(meta, "current_cycle", "cycle");
  const model =
    stringFromSessionMeta(meta, "model") ??
    stringFromSessionMeta(meta, "provider_model") ??
    "default";
  const used = numberFromMeta(
    meta,
    "context_tokens",
    "current_context_tokens",
    "token_count",
  );
  const max = numberFromMeta(
    meta,
    "context_window",
    "max_context_tokens",
    "token_budget",
  );
  const total = numberFromMeta(meta, "total_tokens", "cumulative_tokens");
  const requests = numberFromMeta(
    meta,
    "outbound_ai_request_count",
    "provider_request_count",
  );
  const sessionTitle =
    stringFromSessionMeta(meta, "title") ??
    stringFromSessionMeta(meta, "name") ??
    "Egregore session";
  const visibleMetaRows = meta
    ? Object.entries(meta)
        .filter(([key]) => !isHiddenSessionDetailMetaKey(key))
        .sort(([left], [right]) => left.localeCompare(right))
        .slice(0, 18)
    : [];
  const details: SessionBriefDetailCard[] = [
    {
      id: "profile",
      title: "Profile",
      rows: [
        { label: "Session", value: sessionId ?? "No active session", mono: true },
        { label: "Model", value: model, mono: true },
        { label: "Cycle", value: currentCycle ?? "—" },
        { label: "Stored at", value: directory ?? "—", mono: true },
      ],
      actions: sessionId
        ? [
            {
              label: "Copy session id",
              run: () => void copyTextToClipboard(sessionId),
            },
          ]
        : undefined,
    },
    {
      id: "runtime",
      title: "Runtime",
      rows: [
        { label: "Provider calls", value: requests ?? 0 },
        { label: "Raw rows", value: rawRequestCount ?? "—" },
        {
          label: "Raw log",
          value:
            stringFromSessionMeta(meta, "raw_requests_path") ??
            stringFromSessionMeta(meta, "provider_requests_path") ??
            "—",
          mono: true,
        },
      ],
    },
  ];

  if (visibleMetaRows.length > 0) {
    details.push({
      id: "meta",
      title: "Metadata",
      rows: visibleMetaRows.map(([key, value]) => ({
        label: key,
        value: formatSessionMetaValue(value),
        mono: typeof value === "string" && value.includes("/"),
      })),
    });
  }

  return {
    hero: {
      name: sessionTitle,
      avatar: { kind: "profile-glyph", seed: sessionTitle },
      status: {
        state: currentCycle == null ? "idle" : "running",
        label:
          currentCycle == null ? "idle" : `running · cycle ${currentCycle}`,
      },
      model: { id: model },
      project: stringFromSessionMeta(meta, "project") ?? "Lens",
      worktree:
        stringFromSessionMeta(meta, "worktree") ??
        stringFromSessionMeta(meta, "cwd") ??
        "current",
      provenance: {
        id: "egregore",
        logo: { kind: "text", value: "EG" },
        title: "Egregore",
      },
    },
    // Honest strip: numbers only when the session meta reports them.
    context: {
      ...(used != null && max != null ? { used, max } : {}),
      ...(total != null ? { total } : {}),
    },
    drilldown: {
      latest: [],
      history: { initial: [], total: 0 },
      search: async () => [],
    },
    tasks: {
      subagents: [],
      background: [],
    },
    session: [
      {
        kind: "chips",
        id: "tools",
        label: "Tools available",
        items: [],
      },
    ],
    details,
  };
}

function numberFromMeta(
  meta: Record<string, unknown> | null,
  ...keys: string[]
): number | null {
  for (const key of keys) {
    const value = meta?.[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function formatSessionMetaValue(value: unknown): string {
  if (value == null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

function stringFromSessionMeta(
  meta: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = meta?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isHiddenSessionDetailMetaKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    normalized === "instructions" ||
    normalized.endsWith("_instructions") ||
    normalized === "profile_snapshot" ||
    normalized === "profiles_snapshot"
  );
}
