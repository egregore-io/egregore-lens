import { describe, expect, it, vi } from "vitest";
import {
  buildComposerCommands,
  formatHarnessLabel,
  readRecentCommands,
  recentScopeKey,
  recordRecentCommand,
  type RecentStorageLike,
} from "./composerCommands";
import type { NexusCommandCatalog } from "./runtime";

function memoryStorage(initial: Record<string, unknown> = {}): RecentStorageLike {
  const data = new Map<string, unknown>(Object.entries(initial));
  return {
    get: <T = unknown>(key: string) => data.get(key) as T | undefined,
    set: vi.fn(async (key: string, value: unknown) => {
      data.set(key, value);
    }),
  };
}

describe("composerCommands", () => {
  it("formats harness subtitles cleanly", () => {
    expect(formatHarnessLabel("claude")).toBe("Claude Code");
    expect(formatHarnessLabel("codex")).toBe("Codex");
    expect(formatHarnessLabel("agy")).toBe("Antigravity");
    expect(formatHarnessLabel("antigravity")).toBe("Antigravity");
    expect(formatHarnessLabel("opencode")).toBe("OpenCode");
    expect(formatHarnessLabel("hermes")).toBe("Hermes");
    expect(formatHarnessLabel("unknown")).toBeUndefined();
    expect(formatHarnessLabel(null)).toBeUndefined();
  });

  it("preserves /compact metadata, filters internal send_now, and merges harness builtins + skills", () => {
    const catalog: NexusCommandCatalog = {
      harness: "claude",
      catalogVersion: "v1",
      commands: [
        {
          name: "compact",
          class: "gateway",
          invocation: "structured",
          description: "Generic catalog compact should not overwrite /compact",
          args: [],
        },
        {
          name: "send_now",
          class: "gateway",
          invocation: "structured",
          description: "Internal queue verb",
          args: [],
        },
        {
          name: "model",
          class: "harness",
          invocation: "structured",
          description: "Switch the session model",
          args: [{ name: "model", type: "string", required: true }],
        },
      ],
    };

    const result = buildComposerCommands({
      harness: "claude",
      transport: "pty",
      commandCatalog: catalog,
      skills: [
        {
          name: "code-review",
          description: "Plugin review",
          source: "plugin",
          argument: "[depth]",
        },
        {
          name: "nexus-bus",
          description: "Project bus skill",
          source: "project",
        },
        {
          name: "review",
          description: "User skill shadowed by builtin",
          source: "user",
        },
        {
          name: "nexus-bus",
          description: "User duplicate shadowed by project",
          source: "user",
        },
      ],
    });

    expect(result.label).toBe("Commands and skills");
    expect(result.subtitle).toBe("Claude Code");
    expect(result.emptyMessage).toBe("This agent has not reported any commands or skills.");

    const byName = new Map(result.items.map((item) => [item.name, item]));
    expect(byName.has("send_now")).toBe(false);

    // /compact preserves exact T-395 metadata
    expect(byName.get("compact")).toMatchObject({
      name: "compact",
      icon: "compact",
      acceptsAttachments: false,
      argument: "[what to keep]",
      inputHint: "what to keep (optional)",
      source: "builtin",
      sourceLabel: "Built-in command",
    });

    // Catalog /model keeps exact required arg <model> and overrides builtin /model
    expect(byName.get("model")).toMatchObject({
      name: "model",
      description: "Switch the session model",
      argument: "<model>",
      source: "builtin",
      sourceLabel: "Built-in command",
    });

    // Harness builtin /review wins over user skill named review
    expect(byName.get("review")).toMatchObject({
      name: "review",
      source: "builtin",
      sourceLabel: "Built-in command",
    });

    // Project skill wins over user skill with same name and uses Claude /<name>
    expect(byName.get("nexus-bus")).toMatchObject({
      name: "nexus-bus",
      description: "Project bus skill",
      source: "project",
      sourceLabel: "Project skill",
      displayPrefix: "/",
      insertText: "/nexus-bus ",
    });

    expect(byName.get("code-review")).toMatchObject({
      name: "code-review",
      source: "plugin",
      sourceLabel: "Plugin skill",
      displayPrefix: "/",
      insertText: "/code-review ",
      argument: "[depth]",
    });
  });

  it("encodes Codex $skill invocation, gates PTY-only built-ins off headless/app-server lanes, and stays honest on agy/opencode/hermes", () => {
    const codex = buildComposerCommands({
      harness: "codex",
      transport: "codex-appserver",
      skills: [{ name: "nexus-bus", description: "Bus skill", source: "project" }],
    });
    const codexCompact = codex.items.find((c) => c.name === "compact");
    expect(codexCompact).toMatchObject({
      inputHint: "no note for Codex · Enter",
      acceptsAttachments: false,
    });
    expect(codexCompact?.argument).toBeUndefined();
    // Unverified TUI-only slash commands are never advertised on Codex app-server
    for (const tuiOnly of ["clear", "diff", "mcp", "init", "status", "model", "review"]) {
      expect(codex.items.some((c) => c.name === tuiOnly)).toBe(false);
    }
    expect(codex.items.find((c) => c.name === "nexus-bus")).toMatchObject({
      name: "nexus-bus",
      displayPrefix: "$",
      insertText: "$nexus-bus ",
      source: "project",
    });

    // Headless Claude ACP without native command advertisement omits PTY-only built-ins
    const claudeAcp = buildComposerCommands({
      harness: "claude",
      transport: "acp",
      skills: [{ name: "deploy", description: "Deploy", source: "project" }],
    });
    expect(claudeAcp.items.map((c) => c.name)).toEqual(["compact", "deploy"]);
    expect(claudeAcp.items[1]).toMatchObject({
      displayPrefix: "/",
      insertText: "/deploy ",
    });

    // Headed AGY exposes real AGY slash commands + explicit skill prompt; headless omits PTY built-ins
    const agyPty = buildComposerCommands({
      harness: "antigravity",
      transport: "pty",
      skills: [{ name: "hyperframes", description: "Video skill", source: "user" }],
    });
    expect(agyPty.items.some((c) => c.name === "plan")).toBe(true);
    expect(agyPty.items.some((c) => c.name === "grill-me")).toBe(true);
    expect(agyPty.items.some((c) => c.name === "rewind")).toBe(false);
    expect(agyPty.items.find((c) => c.name === "hyperframes")).toMatchObject({
      displayPrefix: "/",
      insertText: "Use the hyperframes skill: ",
    });

    const agyAcp = buildComposerCommands({
      harness: "agy",
      transport: "acp",
      skills: [{ name: "hyperframes", description: "Video skill", source: "user" }],
    });
    expect(agyAcp.items.map((c) => c.name)).toEqual(["compact", "hyperframes"]);

    // OpenCode & Hermes expose /compact disabledReason + Gateway catalog + skills, no speculative built-ins
    const opencode = buildComposerCommands({
      harness: "opencode",
      transport: "opencode-plugin",
      skills: [{ name: "oc-skill", description: "OpenCode skill", source: "project" }],
    });
    expect(opencode.items.find((c) => c.name === "compact")).toMatchObject({
      disabledReason: "This agent can't compact from Lens.",
      description: "Not available for this agent",
    });
    expect(opencode.items.map((c) => c.name)).toEqual(["compact", "oc-skill"]);
    expect(opencode.items[1]).toMatchObject({
      insertText: "Use the oc-skill skill: ",
    });

    const hermes = buildComposerCommands({
      harness: "hermes",
      transport: "pty",
      skills: [{ name: "hm-skill", description: "Hermes skill", source: "user" }],
    });
    expect(hermes.items.find((c) => c.name === "compact")?.disabledReason).toBe(
      "This agent can't compact from Lens.",
    );
    expect(hermes.items.map((c) => c.name)).toEqual(["compact", "hm-skill"]);
  });

  it("tracks recents per agent/harness bounded to 5 and orders recent items first", () => {
    const storage = memoryStorage();
    const claudeKey = recentScopeKey("a_claude", "claude");
    const codexKey = recentScopeKey("a_codex", "codex");

    for (const name of ["init", "status", "clear", "review", "nexus-bus", "model"]) {
      recordRecentCommand(storage, claudeKey, name);
    }
    recordRecentCommand(storage, codexKey, "nexus-bus");

    // Bounded to last 5, newest first; init fell off
    expect(readRecentCommands(storage, claudeKey)).toEqual([
      "model",
      "nexus-bus",
      "review",
      "clear",
      "status",
    ]);
    // Per-agent isolation
    expect(readRecentCommands(storage, codexKey)).toEqual(["nexus-bus"]);

    const merged = buildComposerCommands({
      harness: "claude",
      transport: "pty",
      recentNames: readRecentCommands(storage, claudeKey),
      skills: [{ name: "nexus-bus", description: "Bus skill", source: "project" }],
    });

    expect(merged.items.slice(0, 5).map((item) => [item.name, item.recent])).toEqual([
      ["model", true],
      ["nexus-bus", true],
      ["review", true],
      ["clear", true],
      ["status", true],
    ]);
    expect(merged.items.slice(5).every((item) => !item.recent)).toBe(true);
  });
});
