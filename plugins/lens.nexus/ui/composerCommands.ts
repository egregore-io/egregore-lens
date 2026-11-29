import type { ChatPlaneContract } from "./plugin-api";
import { compactHint, compactSupport } from "./composerCompact";
import type { NexusCommandCatalog, NexusCommandDescriptor } from "./runtime";

type CommandsAddOn = NonNullable<
  NonNullable<Parameters<ChatPlaneContract["buildConversation"]>[0]["addOns"]>["commands"]
>;
export type ChatComposerCommand = CommandsAddOn["items"][number];
export type ChatComposerCommandSource = NonNullable<ChatComposerCommand["source"]>;

export type AgentSkillSource = "project" | "user" | "plugin";

export type AgentSkillEntry = {
  name: string;
  description: string;
  source: AgentSkillSource;
  argument?: string | null;
};

export type SessionSkillsResult = {
  harness: string | null;
  skills: readonly AgentSkillEntry[];
};

export type RecentStorageLike = {
  get?<T = unknown>(key: string): T | undefined;
  set?(key: string, value: unknown): Promise<void> | void;
};

const MAX_RECENT_COMMANDS = 5;
export const RECENT_COMMANDS_STORAGE_KEY = "composerRecentCommands:v1";

const BUILTIN_SOURCE_LABEL = "Built-in command";
const SKILL_SOURCE_LABELS: Record<AgentSkillSource, string> = {
  project: "Project skill",
  user: "Your skill",
  plugin: "Plugin skill",
};
const SKILL_SOURCE_ORDER: Record<AgentSkillSource, number> = {
  project: 0,
  user: 1,
  plugin: 2,
};

/** Internal Gateway verbs that are never user-facing slash commands. */
const INTERNAL_GATEWAY_COMMANDS = new Set(["send_now"]);

type HarnessKey = "claude" | "codex" | "agy" | "opencode" | "hermes";

const HARNESS_LABELS: Record<HarnessKey, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  opencode: "OpenCode",
  hermes: "Hermes",
};

const HARNESS_BUILTIN_COMMANDS: Record<
  HarnessKey,
  readonly Omit<ChatComposerCommand, "source" | "sourceLabel">[]
> = {
  claude: [
    {
      name: "review",
      description: "Review the current changes",
      argument: "[what to review]",
    },
    {
      name: "clear",
      icon: "clear",
      description: "Start over with an empty conversation",
    },
    {
      name: "model",
      icon: "model",
      description: "Change the model",
      argument: "[model]",
    },
    {
      name: "status",
      description: "Show session settings and status",
    },
    {
      name: "init",
      description: "Write project instructions from the codebase",
    },
    {
      name: "cost",
      description: "Show token usage and session cost",
    },
    {
      name: "context",
      description: "Inspect current context window usage",
    },
    {
      name: "doctor",
      description: "Check Claude Code installation and health",
    },
    {
      name: "mcp",
      description: "List connected MCP tool servers",
    },
  ],
  codex: [
    {
      name: "review",
      description: "Review the working tree",
      argument: "[target]",
    },
    {
      name: "diff",
      description: "Show pending changes in the working tree",
    },
    {
      name: "status",
      description: "Show session settings and limits",
    },
    {
      name: "model",
      icon: "model",
      description: "Change the model",
      argument: "[model]",
    },
    {
      name: "mcp",
      description: "List connected tool servers",
    },
    {
      name: "init",
      description: "Create the agent instructions file",
    },
    {
      name: "clear",
      icon: "clear",
      description: "Start a fresh conversation",
    },
  ],
  agy: [
    {
      name: "plan",
      description: "Draft a plan before changing anything",
    },
    {
      name: "rewind",
      description: "Go back to an earlier point",
    },
    {
      name: "browser",
      description: "Open the built-in browser on a page",
      argument: "[url]",
    },
    {
      name: "clear",
      icon: "clear",
      description: "Start a fresh conversation",
    },
  ],
  opencode: [
    {
      name: "init",
      description: "Create or update AGENTS.md for this project",
    },
    {
      name: "clear",
      icon: "clear",
      description: "Start a fresh conversation",
    },
    {
      name: "model",
      icon: "model",
      description: "Change the model",
      argument: "[model]",
    },
    {
      name: "sessions",
      description: "List or switch recent sessions",
    },
    {
      name: "share",
      description: "Share the current session",
    },
    {
      name: "help",
      description: "Show available commands and shortcuts",
    },
  ],
  hermes: [
    {
      name: "model",
      icon: "model",
      description: "Change the model",
      argument: "[model]",
    },
    {
      name: "clear",
      icon: "clear",
      description: "Start a fresh conversation",
    },
    {
      name: "status",
      description: "Show session status and limits",
    },
    {
      name: "help",
      description: "Show available commands",
    },
  ],
};

export function normalizeHarnessName(
  harness: string | null | undefined,
): HarnessKey | null {
  const value = (harness ?? "").trim().toLowerCase();
  if (!value) return null;
  if (value === "antigravity" || value === "agy") return "agy";
  if (
    value === "claude" ||
    value === "codex" ||
    value === "opencode" ||
    value === "hermes"
  ) {
    return value;
  }
  return null;
}

export function formatHarnessLabel(
  harness: string | null | undefined,
): string | undefined {
  const key = normalizeHarnessName(harness);
  return key ? HARNESS_LABELS[key] : undefined;
}

export function recentScopeKey(
  agentId: string | null | undefined,
  harness: string | null | undefined,
): string {
  const id = (agentId ?? "").trim();
  if (id) return id;
  return normalizeHarnessName(harness) ?? (harness ?? "").trim().toLowerCase();
}

function readRecentStore(
  storage: RecentStorageLike | null | undefined,
): Record<string, string[]> {
  if (!storage?.get) return {};
  try {
    const raw = storage.get<unknown>(RECENT_COMMANDS_STORAGE_KEY);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const parsed: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!Array.isArray(value)) continue;
      const cleaned = value
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
      const deduped: string[] = [];
      for (const name of cleaned) {
        if (!deduped.includes(name)) deduped.push(name);
        if (deduped.length >= MAX_RECENT_COMMANDS) break;
      }
      if (deduped.length > 0) parsed[key] = deduped;
    }
    return parsed;
  } catch {
    return {};
  }
}

export function readRecentCommands(
  storage: RecentStorageLike | null | undefined,
  scopeKey: string,
): readonly string[] {
  const key = scopeKey.trim();
  if (!key) return [];
  return readRecentStore(storage)[key] ?? [];
}

export function recordRecentCommand(
  storage: RecentStorageLike | null | undefined,
  scopeKey: string,
  commandName: string,
): readonly string[] {
  const key = scopeKey.trim();
  const normalized = commandName.trim().toLowerCase();
  if (!key || !normalized) return [];
  const store = readRecentStore(storage);
  const existing = store[key] ?? [];
  const next = [
    normalized,
    ...existing.filter((entry) => entry !== normalized),
  ].slice(0, MAX_RECENT_COMMANDS);
  const nextStore = { ...store, [key]: next };
  try {
    void storage?.set?.(RECENT_COMMANDS_STORAGE_KEY, nextStore);
  } catch {
    // Persistence is best-effort; caller state still reflects the selection.
  }
  return next;
}

function buildCompactCommand(
  harness: string | null | undefined,
  transport: string | null | undefined,
): ChatComposerCommand {
  const support = compactSupport(harness, transport);
  const hint =
    harness === "codex"
      ? "no note for Codex · Enter"
      : compactHint(support);
  return {
    name: "compact",
    icon: "compact",
    source: "builtin",
    sourceLabel: BUILTIN_SOURCE_LABEL,
    acceptsAttachments: false,
    description:
      support === "unsupported"
        ? "Not available for this agent"
        : "Swap the conversation so far for a summary",
    ...(support === "unsupported"
      ? { disabledReason: "This agent can't compact from Lens." }
      : {}),
    ...(hint ? { inputHint: hint } : {}),
    ...(support === "full" ? { argument: "[what to keep]" } : {}),
    ...(support === "message" ? { argument: "[message]" } : {}),
  };
}

function mapCatalogCommand(
  command: NexusCommandDescriptor,
): ChatComposerCommand {
  const argument = command.args
    .map(({ name, required }) => (required ? `<${name}>` : `[${name}]`))
    .join(" ");
  return {
    name: command.name,
    source: "builtin",
    sourceLabel: BUILTIN_SOURCE_LABEL,
    description:
      command.description ||
      command.title ||
      (command.name === "model"
        ? "Change the model"
        : command.name === "clear"
          ? "Start over with an empty conversation"
          : ""),
    ...(command.name === "model" || command.name === "clear"
      ? { icon: command.name }
      : {}),
    ...(argument ? { argument } : {}),
  };
}

function mapSkillEntry(skill: AgentSkillEntry): ChatComposerCommand {
  const source: ChatComposerCommandSource = skill.source;
  return {
    name: skill.name,
    description: skill.description,
    source,
    sourceLabel: SKILL_SOURCE_LABELS[source],
    ...(skill.argument ? { argument: skill.argument } : {}),
  };
}

export function buildComposerCommands(options: {
  harness: string | null | undefined;
  transport?: string | null;
  commandCatalog?: NexusCommandCatalog | null;
  skills?: readonly AgentSkillEntry[] | null;
  recentNames?: readonly string[];
  onSelect?: (command: ChatComposerCommand) => void;
}): CommandsAddOn {
  const normalizedHarness = normalizeHarnessName(options.harness);
  const subtitle = formatHarnessLabel(options.harness);
  const seen = new Set<string>();
  const merged: ChatComposerCommand[] = [];

  const pushUnique = (command: ChatComposerCommand) => {
    const key = command.name.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    merged.push(command);
  };

  // 1. Dedicated /compact handler metadata.
  pushUnique(buildCompactCommand(options.harness, options.transport));

  // 2. Gateway commandCatalog descriptors (excluding internal-only verbs).
  for (const descriptor of options.commandCatalog?.commands ?? []) {
    const lower = descriptor.name.trim().toLowerCase();
    if (!lower || lower === "compact" || INTERNAL_GATEWAY_COMMANDS.has(lower)) {
      continue;
    }
    pushUnique(mapCatalogCommand(descriptor));
  }

  // 3. Harness-aware built-in slash commands.
  if (normalizedHarness) {
    for (const builtin of HARNESS_BUILTIN_COMMANDS[normalizedHarness]) {
      pushUnique({
        ...builtin,
        source: "builtin",
        sourceLabel: BUILTIN_SOURCE_LABEL,
      });
    }
  }

  // 4. Discovered per-agent skills (project > user > plugin).
  const orderedSkills = [...(options.skills ?? [])].sort(
    (a, b) => SKILL_SOURCE_ORDER[a.source] - SKILL_SOURCE_ORDER[b.source],
  );
  for (const skill of orderedSkills) {
    pushUnique(mapSkillEntry(skill));
  }

  // Mark and hoist recents (up to 5, ordered by recency).
  const recentOrder = new Map<string, number>();
  for (const name of options.recentNames ?? []) {
    const key = name.trim().toLowerCase();
    if (key && !recentOrder.has(key)) {
      recentOrder.set(key, recentOrder.size);
    }
    if (recentOrder.size >= MAX_RECENT_COMMANDS) break;
  }

  const annotated = merged.map((command) => {
    const rank = recentOrder.get(command.name.toLowerCase());
    return rank !== undefined ? { ...command, recent: true } : command;
  });

  const recents = annotated
    .filter((command) => command.recent)
    .sort(
      (a, b) =>
        (recentOrder.get(a.name.toLowerCase()) ?? 0) -
        (recentOrder.get(b.name.toLowerCase()) ?? 0),
    );
  const rest = annotated.filter((command) => !command.recent);
  const items = recents.length > 0 ? [...recents, ...rest] : annotated;

  return {
    label: "Commands and skills",
    ...(subtitle ? { subtitle } : {}),
    emptyMessage: "This agent has not reported any commands or skills.",
    items,
    ...(options.onSelect ? { onSelect: options.onSelect } : {}),
  };
}
