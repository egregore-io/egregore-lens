// Nexus agent-lane filler for the kernel session brief surface.
// Real data comes from the roster/runtime/thread gateway rows; capability
// sections still use Earl-approved deterministic stubs until the per-harness
// brief feeds land.
import { useEffect, useMemo, useState } from "react";
import {
  SessionBrief,
  type SessionBriefArtifact,
  type SessionBriefContract,
  type SessionBriefTaskRow,
} from "@/ui/features/sessionBrief";
import type { NexusUi } from "./runtime";
import type { NexusMember, NexusRuntime, NexusThread } from "./model";
import { harnessKind, shortSession } from "./model";
import {
  defaultModelForHarness,
  harnessDescriptor,
  modelCatalogForHarness,
} from "./harnesses";

const MODEL_KEY = (agent: string) => `model:${agent}`;

const STUB_CAPS: Record<
  string,
  { skills: readonly string[]; tools: readonly string[]; mcps: readonly string[] }
> = {
  codex: {
    skills: ["code-edit", "test-run", "pact-read"],
    tools: ["shell", "fs.read", "fs.write", "grep", "git"],
    mcps: ["nexus", "pactree"],
  },
  claude: {
    skills: ["open-design", "design-review", "code-edit"],
    tools: ["shell", "fs.read", "fs.write", "git", "web.fetch"],
    mcps: ["nexus", "pactree", "github"],
  },
  opencode: {
    skills: ["code-edit", "refactor"],
    tools: ["shell", "fs.read", "fs.write"],
    mcps: ["nexus"],
  },
  hermes: {
    skills: ["bus-watch", "triage", "report"],
    tools: ["shell", "fs.read", "nexus.read"],
    mcps: ["nexus"],
  },
  other: { skills: ["code-edit"], tools: ["shell", "fs.read"], mcps: ["nexus"] },
};

const STUB_PROCESSES = [
  "vitest --watch",
  "tsc --noEmit -w",
  "esbuild --serve",
  "git fetch origin",
  "cdp attach :9223",
  "pnpm dev",
  "wire-capture.mjs",
  "rg --json TODO",
  "playwright test",
  "biome check",
  "python backend.py",
  "node sidecar.js",
] as const;

const STUB_ARTIFACTS = [
  "brands/index.ts",
  "brands/prefetch.ts",
  "server.ts",
  "nexus.css",
  "paneResolver.tsx",
  "wire-capture.mjs",
  "design-review.md",
  "chatContractAdapter.ts",
  "RegionFrame.tsx",
  "conformanceGate.ts",
  "viewRef.ts",
  "ProjectsRail.tsx",
  "AppHeader.tsx",
  "step-3-gate.md",
  "extensionPort.ts",
] as const;

const STUB_SUBAGENTS = [
  "harness verifier",
  "diff scout",
  "playwright witness",
  "contract reviewer",
  "log triage",
  "fixture mapper",
] as const;

export function agentModel(
  ui: NexusUi,
  member: NexusMember | null,
  runtime?: NexusRuntime | null,
): string {
  if (!member) return "—";
  const live = (runtime as { model?: string | null } | null | undefined)?.model;
  if (typeof live === "string" && live) return live;
  const stored = ui.ctx.storage?.get<string | null>(MODEL_KEY(member.name), null);
  return stored ?? defaultModelForHarness(member.agent);
}

export function AgentBrief({
  ui,
  name,
  backLabel,
  onBack,
}: {
  ui: NexusUi;
  name: string;
  backLabel?: string;
  onBack?: () => void;
}) {
  const snapshot = ui.store.getSnapshot();
  const member =
    snapshot.members.find((candidate) => candidate.name === name) ?? null;
  const [runtimes, setRuntimes] = useState<readonly NexusRuntime[] | null>(
    null,
  );
  const [model, setModel] = useState(() => agentModel(ui, member, null));

  useEffect(() => {
    let cancelled = false;
    setRuntimes(null);
    void ui.ctx.backend
      .invoke<{ runtimes: NexusRuntime[] }>("agent_runtimes", {
        agentId: name,
      })
      .then((result) => {
        if (!cancelled) setRuntimes(result.runtimes);
      })
      .catch(() => {
        if (!cancelled) setRuntimes([]);
      });
    return () => {
      cancelled = true;
    };
  }, [name, ui.ctx.backend]);

  const runtime =
    runtimes?.find((candidate) => candidate.presence === "online") ??
    runtimes?.[0] ??
    null;

  useEffect(() => {
    const live = (runtime as { model?: string | null } | null)?.model;
    if (typeof live === "string" && live) setModel(live);
  }, [runtime]);

  const contract = useMemo(
    () =>
      buildAgentBriefContract({
        ui,
        name,
        member,
        runtime,
        runtimes,
        model,
        setModel,
        threads: snapshot.threads,
      }),
    [member, model, name, runtime, runtimes, snapshot.threads, ui],
  );

  return (
    <SessionBrief
      contract={contract}
      backLabel={backLabel}
      onBack={onBack}
      testId="nexus-agent-brief"
    />
  );
}

function buildAgentBriefContract({
  ui,
  name,
  member,
  runtime,
  runtimes,
  model,
  setModel,
  threads,
}: {
  ui: NexusUi;
  name: string;
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  runtimes: readonly NexusRuntime[] | null;
  model: string;
  setModel: (model: string) => void;
  threads: readonly NexusThread[];
}): SessionBriefContract {
  const harness = harnessKind(member?.agent);
  const descriptor = harnessDescriptor(harness);
  const online = member?.presence === "online";
  const lastSeen = runtime?.lastHeartbeat ?? runtime?.startedAt ?? null;
  const joinedThreads = threads.filter((thread) => thread.members.includes(name));
  const cwd = runtime?.cwd ?? null;
  const caps = STUB_CAPS[harness] ?? STUB_CAPS.other!;
  const procSeed = stubSeed(`${name}:process`);
  const artifactSeed = stubSeed(`${name}:artifact`);
  const processes = stubPick(
    STUB_PROCESSES,
    procSeed,
    online ? 1 + (procSeed % 4) : procSeed % 2,
  );
  const artifacts = stubPick(STUB_ARTIFACTS, artifactSeed, 3 + (artifactSeed % 4))
    .map((artifact, index) => artifactFor(artifact, index));
  const latest = artifacts.slice(0, 2);
  const historyArtifacts = artifacts.slice(2);
  const maxContext = contextWindowForHarness(harness);
  const usedContext = contextUsedForAgent(name, maxContext);
  const allArtifacts = [...latest, ...historyArtifacts];
  const subagents = stubSubagents(name, online);
  const background = processes.map((process, index) =>
    taskRow({
      id: `process:${process}`,
      label: process,
      detail: index === 0 && online ? "background job" : "completed job",
      live: index === 0 && online,
      turn: 20 + index,
      offsetMs: (index + 1) * 74_000,
    }),
  );

  return {
    hero: {
      name,
      avatar: { kind: "identicon", seed: name },
      status: {
        state: online ? "online" : "offline",
        label: online ? "online" : `offline · ${relTime(lastSeen)}`,
      },
      model: {
        id: model,
        options: modelCatalogForHarness(harness),
        onSwitch: async (next) => {
          await ui.ctx.storage?.set(MODEL_KEY(name), next);
          setModel(next);
        },
      },
      project: projectFromCwd(cwd),
      worktree: worktreeFromCwd(cwd),
      provenance: {
        id: harness,
        logo: { kind: "text", value: harnessLogoText(harness) },
        title: descriptor?.name ?? harness,
      },
    },
    context: {
      used: usedContext,
      max: maxContext,
      total: usedContext + (stubSeed(`${name}:total`) % 620_000),
      compact: async () => {
        try {
          await ui.ctx.backend.invoke("compact", { name });
        } catch (error) {
          ui.ctx.fail(`nexus.compact(${name})`, error);
          throw error;
        }
      },
    },
    drilldown: {
      harnessLink: {
        label: `${descriptor?.name ?? harness} harness · status`,
        open: () =>
          ui.ctx.nav.openSurface(
            "nexus",
            { view: "harness-status", harness },
            { title: `${descriptor?.name ?? harness} harness` },
          ),
      },
      live: online && member?.currentWork
        ? { label: member.currentWork, startedAt: Date.now() - 42_000 }
        : undefined,
      latest,
      history: {
        total: allArtifacts.length,
        initial: historyArtifacts.length
          ? [
              {
                id: "earlier",
                label: `Earlier · turn ${Math.max(1, 37 - historyArtifacts.length)}`,
                artifacts: historyArtifacts,
              },
            ]
          : [],
      },
      search: async (query) => {
        const lowered = query.toLowerCase();
        return allArtifacts.filter(
          (artifact) =>
            artifact.name.toLowerCase().includes(lowered) ||
            artifact.kind.toLowerCase().includes(lowered),
        );
      },
    },
    tasks: {
      subagents,
      background,
    },
    session: [
      {
        kind: "chips",
        id: "tools",
        label: "Tools available",
        items: caps.tools.map((tool, index) => ({ name: tool, on: index < 2 })),
      },
      {
        kind: "chips",
        id: "mcp",
        label: "MCP servers",
        items: caps.mcps.map((server) => ({ name: server, on: true })),
      },
      {
        kind: "skills",
        label: "Skills",
        items: caps.skills.map((skill, index) => ({
          name: skill,
          path: `~/.agents/skills/${skill}`,
          active: index === 0,
          goTo: () => {},
          setActive: async () => {},
        })),
      },
      {
        kind: "chips",
        id: "threads",
        label: "Threads joined",
        items: joinedThreads.map((thread) => ({
          name: `#${thread.name}`,
          on: true,
        })),
      },
    ],
    details: [
      {
        id: "profile",
        title: "Profile",
        rows: [
          { label: "Model", value: model, mono: true },
          { label: "Role", value: member?.role ?? "unassigned" },
          { label: "Project", value: projectFromCwd(cwd) },
          { label: "Identity", value: member?.agentId ?? name, mono: true },
          { label: "Worktrees", value: cwd ? `${worktreeFromCwd(cwd)} · current` : "—" },
        ],
      },
      {
        id: "runtime",
        title: "Runtime",
        rows: [
          { label: "Session", value: shortSession(member?.sessionId ?? ""), mono: true },
          { label: "Transport", value: runtime?.transport ?? "—", mono: true },
          { label: "Harness", value: descriptor?.name ?? harness },
          { label: "Heartbeat", value: relTime(lastSeen) },
          { label: "Folder", value: cwd ?? "—", mono: true },
          { label: "Runtimes", value: runtimes ? runtimes.length : "…" },
        ],
      },
    ],
  };
}

function artifactFor(name: string, index: number): SessionBriefArtifact {
  const kind = artifactKind(name);
  const primary = kind === "diff" ? "diff" : kind === "log" ? "view" : "open";
  return {
    id: `${index}:${name}`,
    name,
    kind,
    turn: 38 - index,
    sub: kind === "diff" ? "code delta" : kind === "log" ? "runtime log" : "file",
    actions: { primary },
  };
}

function taskRow({
  id,
  label,
  detail,
  live,
  turn,
  offsetMs,
}: {
  id: string;
  label: string;
  detail: string;
  live: boolean;
  turn: number;
  offsetMs: number;
}): SessionBriefTaskRow {
  return {
    id,
    label,
    detail,
    live,
    turn,
    startedAt: Date.now() - offsetMs,
    durationMs: live ? undefined : offsetMs,
    open: () => {},
  };
}

function stubSubagents(name: string, online: boolean): SessionBriefTaskRow[] {
  return stubPick(STUB_SUBAGENTS, stubSeed(`${name}:subagent`), online ? 2 : 1)
    .map((label, index) =>
      taskRow({
        id: `subagent:${label}`,
        label,
        detail: index === 0 && online ? "live verifier" : "completed helper",
        live: index === 0 && online,
        turn: 31 + index,
        offsetMs: (index + 2) * 91_000,
      }),
    );
}

function artifactKind(name: string): string {
  if (name.endsWith(".png")) return "png";
  if (name.endsWith(".diff") || name.endsWith(".patch")) return "diff";
  if (name.endsWith(".md")) return "md";
  if (name.endsWith(".html")) return "html";
  if (name.endsWith(".log")) return "log";
  return "diff";
}

function contextWindowForHarness(harness: string): number {
  switch (harness) {
    case "claude":
      return 200_000;
    case "codex":
      return 128_000;
    case "opencode":
      return 128_000;
    case "hermes":
      return 64_000;
    default:
      return 96_000;
  }
}

function contextUsedForAgent(name: string, max: number): number {
  const floor = Math.round(max * 0.22);
  const spread = Math.round(max * 0.58);
  return Math.min(max - 1_024, floor + (stubSeed(`${name}:ctx`) % spread));
}

function projectFromCwd(cwd: string | null | undefined): string {
  if (!cwd) return "—";
  const parts = cwd.split("/").filter(Boolean);
  const projects = parts.lastIndexOf("Projects");
  if (projects >= 0 && parts[projects + 1]) return parts[projects + 1]!;
  return parts.at(-1) ?? "—";
}

function worktreeFromCwd(cwd: string | null | undefined): string {
  if (!cwd) return "—";
  return cwd.split("/").filter(Boolean).at(-1) ?? "—";
}

function harnessLogoText(harness: string): string {
  switch (harness) {
    case "claude":
      return "CL";
    case "codex":
      return "CX";
    case "opencode":
      return "OC";
    case "hermes":
      return "HE";
    default:
      return "NX";
  }
}

function relTime(ms: number | null | undefined): string {
  if (!ms) return "no activity yet";
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function stubSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function stubPick(pool: readonly string[], seed: number, count: number): string[] {
  const source = [...pool];
  const out: string[] = [];
  let s = seed >>> 0;
  for (let i = 0; i < count && source.length > 0; i += 1) {
    out.push(source.splice(s % source.length, 1)[0]!);
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
  }
  return out;
}
