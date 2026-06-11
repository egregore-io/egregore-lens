// Per-mode formatting for system_control decision cards.
//
// Source of truth: egregore's control purposes (see egregore-v2
// internal/plans/2026-06-10-lens-task-control-integration-handoff.md and
// the system_control research of 2026-06-11). Each purpose is a distinct
// MODE with its own semantics; unknown purposes fall back to generic copy
// so new egregore modes degrade gracefully instead of breaking.

import type { ControlRequestEntry } from "@/stores/controlRequests/controlRequests";

type ControlActionFormat = {
  label: string;
  tone?: "default" | "danger";
};

type ControlPurposeFormat = {
  kicker: string;
  title: (entry: ControlRequestEntry) => string;
  detail?: (entry: ControlRequestEntry) => string | null;
  actions: Record<string, ControlActionFormat>;
};

function meta(entry: ControlRequestEntry, key: string): string | null {
  const value = entry.metadata[key];
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

const PURPOSE_FORMATS: Record<string, ControlPurposeFormat> = {
  shell_task_wait: {
    kicker: "shell task",
    title: (entry) => {
      const command = meta(entry, "command");
      return command ? `Still running: ${command}` : "Shell task still running";
    },
    detail: (entry) => {
      const elapsed = meta(entry, "elapsed_seconds");
      const cwd = meta(entry, "cwd");
      const parts = [
        elapsed ? `${elapsed}s elapsed` : null,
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
  tool_task_wait: {
    kicker: "tool call",
    title: (entry) => {
      const tool = meta(entry, "tool_name");
      return tool ? `${tool} is running long` : "Tool call running long";
    },
    detail: (entry) => {
      const timeout = meta(entry, "timeout_seconds");
      return timeout ? `waited ${timeout}s` : null;
    },
    actions: {
      wait: { label: "Keep waiting" },
      background: { label: "Move to background" },
      kill: { label: "Kill task", tone: "danger" },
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

export function controlRequestKicker(entry: ControlRequestEntry): string {
  return PURPOSE_FORMATS[entry.purpose]?.kicker ?? "decision needed";
}

export function controlRequestTitle(entry: ControlRequestEntry): string {
  const format = PURPOSE_FORMATS[entry.purpose];
  if (format) return format.title(entry);
  const purpose = entry.purpose.replace(/_/g, " ");
  const toolName = meta(entry, "tool_name");
  return toolName ? `${purpose} — ${toolName}` : purpose;
}

export function controlRequestDetail(
  entry: ControlRequestEntry,
): string | null {
  return PURPOSE_FORMATS[entry.purpose]?.detail?.(entry) ?? null;
}

export function controlActionFormat(
  entry: ControlRequestEntry,
  action: string,
): ControlActionFormat {
  return (
    PURPOSE_FORMATS[entry.purpose]?.actions[action] ?? {
      label: action.replace(/_/g, " "),
    }
  );
}
