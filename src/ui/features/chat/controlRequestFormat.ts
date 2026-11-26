// Per-mode formatting for system_control decision cards.
//
// Source of truth: egregore's control purposes (see egregore-v2
// internal/plans/2026-06-10-lens-task-control-integration-handoff.md and
// the system_control research of 2026-06-11). Each purpose is a distinct
// MODE with its own semantics; unknown purposes fall back to generic copy
// so new egregore modes degrade gracefully instead of breaking.

import type { ControlRequestEntry } from "@/stores/controlRequests/controlRequests";

type ControlPresentation = Pick<ControlRequestEntry, "purpose" | "metadata">;

type ControlActionFormat = {
  label: string;
  tone?: "default" | "danger";
};

type ControlPurposeFormat = {
  kicker: string;
  title: (entry: ControlPresentation) => string;
  detail?: (entry: ControlPresentation) => string | null;
  actions: Record<string, ControlActionFormat>;
};

function meta(entry: ControlPresentation, key: string): string | null {
  const value = entry.metadata[key];
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function userMayAnswerControlRequest({
  audience,
}: Pick<ControlRequestEntry, "audience">): boolean {
  return audience === "user" || audience === "both";
}

export function controlRequestVisibleForSession(
  {
    resolution,
    sessionId,
  }: Pick<ControlRequestEntry, "resolution" | "sessionId">,
  activeSessionId: string | null,
): boolean {
  // A request belongs to exactly ONE session — the one whose agent is asking —
  // and shows only there (read off the current session). It is never a
  // global/null card that leaks into every other session and the draft. A
  // request that lost its session anchor (sessionId null) is not "current" and
  // shows nowhere here, rather than everywhere.
  return !resolution && activeSessionId !== null && sessionId === activeSessionId;
}

export function selectVisibleControlRequestsForSession<T extends Pick<ControlRequestEntry, "resolution" | "sessionId" | "audience">>(
  entries: readonly T[],
  activeSessionId: string | null,
): T[] {
  const visible = entries.filter((entry) =>
    controlRequestVisibleForSession(entry, activeSessionId),
  );
  const answerable: T[] = [];
  const passive: T[] = [];
  for (const entry of visible) {
    if (userMayAnswerControlRequest(entry)) answerable.push(entry);
    else passive.push(entry);
  }
  return [...answerable, ...passive];
}

export function selectVisibleControlRequestForSession<T extends Pick<ControlRequestEntry, "resolution" | "sessionId" | "audience">>(
  entries: readonly T[],
  activeSessionId: string | null,
): T | null {
  return selectVisibleControlRequestsForSession(entries, activeSessionId)[0] ?? null;
}

const PURPOSE_FORMATS: Record<string, ControlPurposeFormat> = {
  // ONE generic still-running envelope for every deferred task — shell command
  // or plain tool alike (egregore's runtime `task_wait`, the mirror of
  // `task_complete`). The category rides in metadata: `command` (shell) or
  // `tool_name` (tool); `elapsed_seconds` / `cwd` / `output_tail` when present.
  task_wait: {
    kicker: "running task",
    title: (entry) => {
      const what = meta(entry, "command") ?? meta(entry, "tool_name");
      return what ? `Still running: ${what}` : "Task still running";
    },
    detail: (entry) => {
      const raw = entry.metadata["elapsed_seconds"];
      const seconds =
        typeof raw === "number"
          ? raw
          : typeof raw === "string"
            ? Number(raw)
            : NaN;
      const elapsed = Number.isFinite(seconds) ? Math.round(seconds) : null;
      const cwd = meta(entry, "cwd");
      const parts = [
        elapsed !== null ? `${elapsed}s elapsed` : null,
        cwd ? `in ${cwd}` : null,
      ].filter(Boolean);
      return parts.length ? parts.join(" · ") : null;
    },
    actions: {
      wait: { label: "Keep waiting" },
      read: { label: "Peek at output" },
      background: { label: "Move to background" },
      cancel: { label: "Cancel task", tone: "danger" },
    },
  },
  task_complete: {
    kicker: "task finished",
    title: (entry) => {
      const tool = meta(entry, "tool_name");
      const status = meta(entry, "status");
      const base = tool ? `${tool} finished` : "Background task finished";
      return status && status !== "completed" ? `${base} (${status})` : base;
    },
    actions: {
      read: { label: "Show full output" },
      acknowledge: { label: "Dismiss" },
    },
  },
  runtime_notice: {
    kicker: "runtime notice",
    title: () => "The runtime raised a notice",
    actions: {
      acknowledge: { label: "Acknowledge" },
      dismiss: { label: "Dismiss" },
    },
  },
  agent_message: {
    kicker: "agent message",
    title: () => "Message from another agent",
    actions: {
      accept: { label: "Accept" },
      reply: { label: "Reply" },
      defer: { label: "Defer" },
      ignore: { label: "Ignore" },
    },
  },
  failed_message: {
    kicker: "delivery failed",
    title: () => "A message failed to deliver",
    actions: {
      retry: { label: "Retry" },
      defer: { label: "Defer" },
      drop: { label: "Drop", tone: "danger" },
      escalate: { label: "Escalate" },
    },
  },
  file_close_confirmation: {
    kicker: "file manager",
    title: () => "Close these files?",
    detail: (entry) => meta(entry, "paths"),
    actions: {
      yes: { label: "Close files" },
      no: { label: "Keep open" },
    },
  },
};

export function controlRequestKicker(entry: ControlPresentation): string {
  return PURPOSE_FORMATS[entry.purpose]?.kicker ?? "decision needed";
}

export function controlRequestTitle(entry: ControlPresentation): string {
  const format = PURPOSE_FORMATS[entry.purpose];
  if (format) return format.title(entry);
  const purpose = entry.purpose.replace(/_/g, " ");
  const toolName = meta(entry, "tool_name");
  return toolName ? `${purpose} — ${toolName}` : purpose;
}

export function controlRequestDetail(
  entry: ControlPresentation,
): string | null {
  return PURPOSE_FORMATS[entry.purpose]?.detail?.(entry) ?? null;
}

export function controlActionFormat(
  entry: ControlPresentation,
  action: string,
): ControlActionFormat {
  return (
    PURPOSE_FORMATS[entry.purpose]?.actions[action] ?? {
      label: action.replace(/_/g, " "),
    }
  );
}
