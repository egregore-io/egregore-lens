import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import { ModalDialog } from "@/ui/design/patterns";
import type { SessionDetailsResult } from "@/ports";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import {
  SessionBrief,
  type SessionBriefContract,
  type SessionBriefDetailCard,
} from "@/ui/features/sessionBrief";
import type { OverlayRenderProps } from "@/ui/workbench/overlays/overlayRegistry";

export function SessionDetailsModal({
  overlayRef,
  close,
}: OverlayRenderProps<"session-details">) {
  const { activeSessionMeta, getSessionDetails } = useSessionChromePort();
  const sessionId = overlayRef.sessionId;
  const sessionDirectory = sessionId
    ? `~/.local/share/egregore-lens/sessions/${sessionId}`
    : "No active session";

  const fallbackSessionMeta = activeSessionMeta
    ? ({ ...activeSessionMeta } as Record<string, unknown>)
    : null;

  const [sessionDetails, setSessionDetails] =
    useState<SessionDetailsResult | null>(
      fallbackSessionMeta
        ? {
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
            meta: fallbackSessionMeta,
          }
        : null,
    );

  useEffect(() => {
    let cancelled = false;
    setSessionDetails(
      fallbackSessionMeta
        ? {
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
            meta: fallbackSessionMeta,
          }
        : null,
    );
    getSessionDetails(sessionId)
      .then((details) => {
        if (!cancelled) {
          setSessionDetails({
            ...details,
            meta:
              details.meta && Object.keys(details.meta).length > 0
                ? details.meta
                : fallbackSessionMeta,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSessionDetails({
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
            meta: fallbackSessionMeta,
          });
        }
      });
    return () => {
      cancelled = true;
    };
    // The fallback meta is refreshed by sessionId changes; keeping this effect
    // bound to sessionId matches the previous modal behavior.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const displayedSessionMeta =
    sessionDetails?.meta && Object.keys(sessionDetails.meta).length > 0
      ? sessionDetails.meta
      : fallbackSessionMeta;
  const displayedSessionId = sessionDetails?.session_id ?? sessionId;
  const displayedDirectory = sessionDetails?.directory ?? sessionDirectory;

  return (
    <ModalDialog
      titleId="session-details-title"
      overlayClassName="lens-header-session-overlay"
      panelClassName="lens-header-session-panel"
      header={
        <div className="u-row u-shrink-0 u-gap-3 lens-header-session-head">
          <h2 id="session-details-title" className="lens-header-session-title">
            Session brief
          </h2>
          <IconButton
            type="button"
            aria-label="Close brief"
            variant="ghost"
            size="icon-sm"
            className="lens-header-session-icon-button"
            onClick={close}
          >
            <X className="lens-shell-glyph-md" />
          </IconButton>
        </div>
      }
      footerClassName="lens-header-session-footer u-shrink-0"
      footer={
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="lens-header-session-close"
          onClick={close}
        >
          Close
        </Button>
      }
    >
      <SessionBrief
        contract={buildEgregoreBriefContract({
          directory: displayedDirectory,
          meta: displayedSessionMeta,
          rawRequestCount: sessionDetails?.raw_request_count,
          sessionId: displayedSessionId,
        })}
        testId="egregore-session-brief"
      />
    </ModalDialog>
  );
}

function buildEgregoreBriefContract({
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
  const max =
    numberFromMeta(meta, "context_window", "max_context_tokens", "token_budget") ??
    128_000;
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
    context: {
      used: used ?? Math.min(max, Math.max(0, (requests ?? 0) * 1600)),
      max,
      total:
        numberFromMeta(meta, "total_tokens", "cumulative_tokens") ??
        Math.max(used ?? 0, (requests ?? 0) * 3200),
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
