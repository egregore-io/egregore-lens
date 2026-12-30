"use strict";

const READ_ONLY_DOMAINS = new Set([
  "analytics",
  "context",
  "context_explorer",
  "display_shape",
  "health",
  "lanes",
  "logs",
  "scaffolds",
  "usage",
]);

const EXPLICIT_WRITE_COMMANDS = new Set([
  "board.backfill_git_work",
  "board.inbox_read",
  "comments.review_note",
  "comments.review_open",
  "comments.review_suggestion_set_status",
  "projects.project_page_mark_read",
  "projects.ticket_review",
]);

const EXPLICIT_READ_COMMANDS = new Set([
  "board.discussion_outcomes",
  "board.discussion_relinks",
  "board.jira_connections",
  "board.jira_disconnect_impact",
  "board.jira_project_links",
  "board.shared_discussions_enabled",
  "comments.design_run_read",
  "comments.design_run_scope",
  "comments.file_observe",
  "comments.latest_entry_id",
  "comments.reply_status",
  "comments.review_content",
  "comments.task_summaries",
  "get_context",
  "get_context_explorer_snapshot",
  "get_display_window",
  "get_profile",
  "hydrate_pact_viewport",
  "index_display_shape",
  "list_profiles",
  "list_providers",
  "list_rewind_snapshots",
  "list_scaffolds",
  "list_themes",
  "projects.command_scope",
  "projects.discover_project_setup",
  "projects.project_git_changes",
  "projects.project_mockups_path",
  "projects.project_page_reads",
  "projects.project_page_state",
  "projects.project_skill_file_version",
  "projects.project_status_digest",
  "projects.read_commit",
  "projects.ref_lookup",
  "projects.repo_branches",
  "projects.resolve_commits",
  "projects.resolve_symbols",
  "projects.search_content",
  "read_snippet_css",
  "read_theme_css",
  "record_layout_measurements",
  "themes.discover",
  "themes.read_css",
  "themes.read_snippet",
  "themes.read_view",
]);

const READ_METHODS = new Set([
  "cli_context",
  "discover",
  "entries",
  "find",
  "get",
  "health",
  "history",
  "hydrate",
  "index",
  "list",
  "live",
  "members",
  "model_registry",
  "models",
  "overview",
  "ping",
  "providers",
  "read",
  "recipients",
  "rewinds",
  "roster",
  "search",
  "snapshot",
  "status",
  "subscribe",
  "summaries",
  "summary",
  "threads",
  "unsubscribe",
]);

const READ_PREFIXES = [
  "check_",
  "discover_",
  "find_",
  "get_",
  "inspect_",
  "list_",
  "read_",
  "search_",
];

const READ_SUFFIXES = [
  "_backlinks",
  "_check",
  "_count",
  "_counts",
  "_coverage",
  "_diff",
  "_discover",
  "_facets",
  "_get",
  "_history",
  "_index",
  "_inventory",
  "_links",
  "_list",
  "_observe",
  "_overview",
  "_people",
  "_probe",
  "_projects",
  "_read",
  "_search",
  "_sources",
  "_statistics",
  "_stats",
  "_status",
  "_statuses",
  "_summaries",
  "_summary",
  "_tail",
  "_transcript",
  "_users",
  "_window",
];

const WRITE_TOKENS = new Set([
  "abort",
  "ack",
  "add",
  "address",
  "answer",
  "append",
  "apply",
  "archive",
  "assign",
  "backfill",
  "begin",
  "branch",
  "cancel",
  "clear",
  "close",
  "commit",
  "connect",
  "continue",
  "create",
  "delegate",
  "delete",
  "disable",
  "disconnect",
  "dismiss",
  "dm",
  "edit",
  "enable",
  "enroll",
  "ensure",
  "export",
  "flush",
  "grant",
  "import",
  "ingest",
  "initialise",
  "initialize",
  "inject",
  "install",
  "interrupt",
  "keep",
  "kill",
  "label",
  "launch",
  "lift",
  "link",
  "lock",
  "mark",
  "mint",
  "move",
  "new",
  "note",
  "nudge",
  "open",
  "pause",
  "pin",
  "post",
  "prepare",
  "promote",
  "prompt",
  "put",
  "reattribute",
  "rebuild",
  "receipt",
  "record",
  "register",
  "reject",
  "relink",
  "remove",
  "rename",
  "reopen",
  "reorder",
  "reply",
  "request",
  "reset",
  "resolve",
  "restart",
  "restore",
  "resume",
  "revert",
  "review",
  "revoke",
  "save",
  "select",
  "send",
  "set",
  "sign",
  "start",
  "stop",
  "submit",
  "sweep",
  "switch",
  "sync",
  "take",
  "tick",
  "unassign",
  "undo",
  "uninstall",
  "unlink",
  "unlock",
  "unpin",
  "unregister",
  "update",
  "upsert",
  "withdraw",
  "write",
]);

function classifyInvokeLane(command, options = {}) {
  if (options && options.cancellableRead === true) return "read";
  const normalized = typeof command === "string" ? command.trim() : "";
  if (!normalized) return "read";
  const dot = normalized.indexOf(".");
  const domain = dot >= 0 ? normalized.slice(0, dot) : "";
  const method = dot >= 0 ? normalized.slice(dot + 1) : normalized;
  if (domain === "logs" && method.startsWith("append_")) return "telemetry";
  if (EXPLICIT_WRITE_COMMANDS.has(normalized)) return "write";
  if (READ_ONLY_DOMAINS.has(domain) || EXPLICIT_READ_COMMANDS.has(normalized)) return "read";
  for (const token of method.split("_")) {
    if (WRITE_TOKENS.has(token)) return "write";
  }
  if (
    READ_METHODS.has(method) ||
    READ_PREFIXES.some((prefix) => method.startsWith(prefix)) ||
    READ_SUFFIXES.some((suffix) => method.endsWith(suffix))
  ) {
    return "read";
  }
  return "write";
}

class PendingInvokeRegistry {
  /** `onAnswersAgain`: the first answer after requests were left without one. */
  constructor({ timeoutMs = 35_000, maxPending = 256, onAnswersAgain } = {}) {
    this.timeoutMs = positiveInteger(timeoutMs, 35_000);
    this.maxPending = positiveInteger(maxPending, 256);
    this.entries = new Map();
    this.onAnswersAgain = onAnswersAgain;
    this.unanswered = false;
  }

  get size() {
    return this.entries.size;
  }

  #laneCapacityLimit(lane) {
    if (this.maxPending < 8) return this.maxPending;
    const writeReserve = Math.max(4, Math.floor(this.maxPending / 4));
    const telemetryCap = Math.floor(this.maxPending / 2);
    if (lane === "telemetry") return telemetryCap;
    if (lane === "read") return this.maxPending - writeReserve;
    return this.maxPending;
  }

  register(id, command, resolve, reject, options) {
    const lane = classifyInvokeLane(command, options);
    const limit = this.#laneCapacityLimit(lane);
    if (this.entries.size >= limit) {
      const counts = new Map();
      for (const entry of this.entries.values()) {
        const key = entry.command || "unknown";
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      const top = Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      process.stderr.write(
        `[lens:bridge] pending invoke capacity ${limit}/${this.maxPending} (${lane}) exceeded rejecting ${command || "unknown"}; active: ${top}\n`,
      );
      reject(
        new Error(
          `Python bridge is busy (pending invoke capacity ${this.maxPending} exceeded)`,
        ),
      );
      return false;
    }
    // The Python scheduler allows 105s for a cold agent launch.
    const timeoutMs = command === "nexus.agent_launch" ? Math.max(this.timeoutMs, 110_000) : this.timeoutMs;
    const timer = setTimeout(() => {
      const pending = this.entries.get(id);
      if (!pending) return;
      this.entries.delete(id);
      this.unanswered = true;
      const label = command || "Python bridge invoke";
      process.stderr.write(
        `[lens:bridge] ${label} timed out after ${timeoutMs}ms (remaining pending=${this.entries.size})\n`,
      );
      const timeoutError = new Error(
        `${label} timed out after ${timeoutMs}ms`,
      );
      timeoutError.code = "BACKEND_TIMEOUT";
      timeoutError.label = label;
      timeoutError.timeoutMs = timeoutMs;
      pending.reject(timeoutError);
    }, timeoutMs);
    timer.unref?.();
    this.entries.set(id, { resolve, reject, timer, command: command || "unknown", lane });
    return true;
  }

  resolve(id, value) {
    const pending = this.#take(id);
    if (pending) pending.resolve(value);
    this.#answered();
    return Boolean(pending);
  }

  reject(id, error) {
    const pending = this.#take(id);
    if (pending) pending.reject(error);
    this.#answered();
    return Boolean(pending);
  }

  /** Any answer counts, also a late one that nobody waits for any more. */
  #answered() {
    if (!this.unanswered) return;
    this.unanswered = false;
    this.onAnswersAgain?.();
  }

  rejectAll(error) {
    const entries = Array.from(this.entries.values());
    this.entries.clear();
    if (entries.length > 0) this.unanswered = true;
    for (const pending of entries) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  #take(id) {
    const pending = this.entries.get(id);
    if (!pending) return null;
    this.entries.delete(id);
    clearTimeout(pending.timer);
    return pending;
  }
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

module.exports = { PendingInvokeRegistry, classifyInvokeLane };
