import type { HarnessKind, LaunchableHarness } from "./model";
import { harnessKind } from "./model";

/** Harness identity only. NO model catalogs live here: a model is either
 * reported live by the wire or it is "not reported" — hardcoded pick lists
 * were fabricated data with no runtime backing. */
export type HarnessDescriptor = {
  id: HarnessKind;
  name: string;
};

export const HARNESS_DESCRIPTORS: readonly HarnessDescriptor[] = [
  { id: "claude", name: "Claude" },
  { id: "codex", name: "Codex" },
  { id: "agy", name: "Antigravity" },
  { id: "opencode", name: "opencode" },
  { id: "hermes", name: "Hermes" },
];

export function harnessDescriptor(
  kind: string | null | undefined,
): HarnessDescriptor | null {
  const resolved = harnessKind(kind);
  return (
    HARNESS_DESCRIPTORS.find((descriptor) => descriptor.id === resolved) ?? null
  );
}

const CLI_NAMES: Record<LaunchableHarness, string> = {
  claude: "Claude Code",
  codex: "Codex CLI",
  agy: "Antigravity",
  opencode: "OpenCode",
  hermes: "Hermes Agent",
};

/** Match the daemon's executable lookup diagnostics, including truncated Gateway envelopes.
 * A local PATH check would say nothing about the machine running Nexus. */
export function missingHarnessHint(error: unknown, kind: LaunchableHarness): string | null {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  // Accounts can deny launch before Nexus checks for the executable.
  if (message.includes("no account bound or adopted for agent") && message.includes("harness '" + kind + "'")) {
    return `No account is linked to this agent. Sign in under Settings → Accounts and link the account to the agent. If needed, install ${CLI_NAMES[kind]} on the machine running Nexus.`;
  }
  const missing = /\b(claude|codex|agy|opencode|hermes)(?:\.exe| executable(?: [`'][\w.-]+[`'])?) (?:was not found(?: on PATH|; install)|could not be resolved because PATH is unset)/i.exec(message);
  if (missing?.[1].toLowerCase() !== kind) return null;
  return `Install ${CLI_NAMES[kind]} on the machine running Nexus. Make sure Nexus can run ${kind} from PATH, then try again.`;
}

/** Mid-turn steer support (mirror of lens_nexus/harnesses policy). Claude
 * uses pty injection; Codex uses Nexus WebStream → native turn/steer. */
export function supportsSteer(kind: string | null | undefined): boolean {
  const resolved = harnessKind(kind);
  return resolved === "claude" || resolved === "codex";
}

/** Harnesses known not to report live compaction start/end signals.
 * - opencode: no live compaction start/end lifecycle signal
 * - hermes: emits session:compress source retirement only, not live compaction start/end
 * - pi: no compaction signal */
export const NO_COMPACTION_SIGNAL_HARNESSES: ReadonlySet<string> = new Set([
  "opencode",
  "hermes",
  "pi",
]);

export type ControlSupportLevel = "supported" | "session_advertised" | "unsupported";

export type HarnessControlSupportEntry = Readonly<{
  level: ControlSupportLevel;
  label: string;
  detail: string;
}>;

export type HarnessControlSupport = Readonly<{
  harness: HarnessKind;
  modelSwitch: Readonly<{
    headed: HarnessControlSupportEntry;
    headless: HarnessControlSupportEntry;
  }>;
  compact: Readonly<{
    headed: HarnessControlSupportEntry;
    headless: HarnessControlSupportEntry;
  }>;
}>;

/**
 * Per-harness chat control support baseline (TH-572).
 *
 * Lists whether Model switch and Compact are natively wired, session-advertised,
 * or explicitly unsupported per mode so operators never confuse a missing
 * capability with a broken chat lane. Live sessions remain authoritative for
 * runtime-advertised options.
 */
export const HARNESS_CONTROL_SUPPORT: Readonly<
  Partial<Record<HarnessKind, HarnessControlSupport>>
> = {
  claude: {
    harness: "claude",
    modelSwitch: {
      headed: { level: "session_advertised", label: "Session-advertised", detail: "Queued native switch when advertised by the session" },
      headless: { level: "supported", label: "Supported", detail: "Advertised ACP model configuration" },
    },
    compact: {
      headed: { level: "supported", label: "Supported", detail: "Native /compact command with receipt matching" },
      headless: { level: "supported", label: "Supported", detail: "Advertised ACP compact command" },
    },
  },
  codex: {
    harness: "codex",
    modelSwitch: {
      headed: { level: "session_advertised", label: "Session-advertised", detail: "Queued app-server switch when advertised" },
      headless: { level: "supported", label: "Supported", detail: "Advertised ACP model configuration" },
    },
    compact: {
      headed: { level: "supported", label: "Supported", detail: "Native app-server compact control" },
      headless: { level: "supported", label: "Supported", detail: "Native adapter compact command" },
    },
  },
  agy: {
    harness: "agy",
    modelSwitch: {
      headed: { level: "session_advertised", label: "Session-advertised", detail: "Queued native switch when advertised by the session" },
      headless: { level: "session_advertised", label: "Session-advertised", detail: "Shown read-only with explicit notice when unverified" },
    },
    compact: {
      headed: { level: "session_advertised", label: "Session-advertised", detail: "Native compact command when advertised" },
      headless: { level: "supported", label: "Supported", detail: "Advertised ACP compact command" },
    },
  },
  opencode: {
    harness: "opencode",
    modelSwitch: {
      headed: { level: "session_advertised", label: "Session-advertised", detail: "Plugin selection only; explicit unsupported notice when unavailable" },
      headless: { level: "session_advertised", label: "Session-advertised", detail: "Advertised ACP config only; explicit unsupported notice otherwise" },
    },
    compact: {
      headed: { level: "unsupported", label: "Unsupported", detail: "No headed compact control; explicit notice shown in chat" },
      headless: { level: "session_advertised", label: "Session-advertised", detail: "Requires advertised ACP compact command; explicit notice otherwise" },
    },
  },
  hermes: {
    harness: "hermes",
    modelSwitch: {
      headed: { level: "unsupported", label: "Unsupported", detail: "Model switching is not wired for headed Hermes sessions" },
      headless: { level: "session_advertised", label: "Session-advertised", detail: "Advertised ACP config only; explicit notice otherwise" },
    },
    compact: {
      headed: { level: "unsupported", label: "Unsupported", detail: "No live compaction signal; explicit notice shown in chat" },
      headless: { level: "unsupported", label: "Unsupported", detail: "No live compaction signal; explicit notice shown in chat" },
    },
  },
  pi: {
    harness: "pi",
    modelSwitch: {
      headed: { level: "unsupported", label: "Unsupported", detail: "Harness not offered for interactive switching" },
      headless: { level: "unsupported", label: "Unsupported", detail: "Harness not offered for interactive switching" },
    },
    compact: {
      headed: { level: "unsupported", label: "Unsupported", detail: "No compaction support" },
      headless: { level: "unsupported", label: "Unsupported", detail: "No compaction support" },
    },
  },
};

export function harnessControlSupport(
  kind: string | null | undefined,
): HarnessControlSupport | null {
  const resolved = harnessKind(kind);
  return HARNESS_CONTROL_SUPPORT[resolved] ?? null;
}
