// Agent brief (AB-1..AB-7, Threads & Agents route spec) — the inspector
// drill-in for a single agent. Markup ports the wire reference
// (internal/threads-agents-route/wire/variants/nexus-threads.html, agent
// detail renderer); grounded data is real runtime state: roster member +
// per-agent runtimes + threads joined. Capability sections the gateway
// cannot ground yet (skills/tools/MCP/processes/artifacts) render the wire's
// deterministic STUB pools (Earl 2026-07-05: stub what we can't make) —
// brief-data-spec.md maps the real feed that replaces each one.
import { useEffect, useMemo, useRef, useState } from "react";
import type { NexusUi } from "./runtime";
import type { NexusMember, NexusRuntime, NexusThread } from "./model";
import { harnessKind, shortSession } from "./model";
import { HarnessBadge } from "./shared";
import { Identicon } from "./identicon";

/** Wire model tables (HMODEL/MODELS) — harness-appropriate pickers.
 * STUB (Earl 2026-07-05): the gateway does not carry the agent's live model
 * yet — the chip prefers the ACTUAL model when a runtime reports one, then
 * the operator's stored pick, then these harness stubs. Gateway ask filed. */
const STUB_MODEL: Record<string, string> = {
  claude: "claude-opus-4.8",
  codex: "gpt-5-codex",
  opencode: "qwen3-coder-480b",
};
const MODELS: Record<string, readonly string[]> = {
  claude: ["claude-opus-4.8", "claude-sonnet-4.8", "claude-haiku-4.5"],
  codex: ["gpt-5-codex", "gpt-5.1", "o4-mini"],
  opencode: ["qwen3-coder-480b", "deepseek-v3.2", "kimi-k2"],
};

const MODEL_KEY = (agent: string) => `model:${agent}`;

/** Wire capability pools (HCAPS/PROC_POOL/ARTIFACT_POOL) — STUB (Earl
 * 2026-07-05: "for now stub the data we can't make"). Deterministic per
 * agent via the wire's seeded pick; replaced section-by-section as the
 * brief-data-spec feeds land (internal/threads-agents-route/brief-data-spec.md). */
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
  other: { skills: ["code-edit"], tools: ["shell", "fs.read"], mcps: ["nexus"] },
};
const STUB_PROCESSES = [
  "vitest --watch", "tsc --noEmit -w", "esbuild --serve", "git fetch origin",
  "cdp attach :9223", "pnpm dev", "wire-capture.mjs", "rg --json TODO",
  "playwright test", "biome check", "python backend.py", "node sidecar.js",
] as const;
const STUB_ARTIFACTS = [
  "brands/index.ts", "brands/prefetch.ts", "server.ts", "nexus.css",
  "paneResolver.tsx", "wire-capture.mjs", "design-review.md",
  "chatContractAdapter.ts", "RegionFrame.tsx", "conformanceGate.ts",
  "viewRef.ts", "ProjectsRail.tsx", "AppHeader.tsx", "step-3-gate.md",
  "extensionPort.ts",
] as const;

/** FNV-1a, matching the wire's nxSeed (and identicon.ts). */
function stubSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Wire nxPick — seeded sample without replacement. Math.imul, not a raw
 * multiply: the wire's literal `seed * 1103515245` overflows the double
 * mantissa (the identicon empty-marks bug). */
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

export function agentModel(
  ui: NexusUi,
  member: NexusMember | null,
  runtime?: NexusRuntime | null,
): string {
  if (!member) return "—";
  // Actual model first — the gateway runtime row will carry it once the
  // capability feed lands; today it's absent and the chain falls through.
  const live = (runtime as { model?: string | null } | null | undefined)?.model;
  if (typeof live === "string" && live) return live;
  const stored = ui.ctx.storage?.get<string | null>(MODEL_KEY(member.name), null);
  return stored ?? STUB_MODEL[harnessKind(member.agent)] ?? "—";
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

/** AB-2 — foldable, searchable, capped-viewport capability section.
 * Folded by default; own filter field; own empty state. */
function BriefSection({
  label,
  noun,
  items,
  unavailable,
  onItem,
}: {
  label: string;
  noun: string;
  items: readonly string[];
  /** Honest empty: the gateway carries no data for this section yet. */
  unavailable?: string;
  onItem?: (item: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const shown = useMemo(
    () =>
      query
        ? items.filter((item) =>
            item.toLowerCase().includes(query.toLowerCase()),
          )
        : items,
    [items, query],
  );
  return (
    <div className="nx-det-sect" data-testid={`brief-section-${noun}`}>
      <button
        type="button"
        className="nx-det-label nx-det-foldbtn"
        data-open={open ? "true" : "false"}
        onClick={() => setOpen((previous) => !previous)}
      >
        <span className="nx-det-chev" aria-hidden="true">
          ›
        </span>
        {label} <span className="c">{items.length}</span>
      </button>
      {open ? (
        unavailable ? (
          <div className="nx-det-unavailable">{unavailable}</div>
        ) : (
          <>
            <input
              className="nx-det-search"
              placeholder={`Filter ${noun}s…`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div className="nx-det-list">
              {shown.length === 0 ? (
                <div className="nx-det-unavailable">No matching {noun}s.</div>
              ) : (
                shown.map((item) =>
                  onItem ? (
                    <button
                      key={item}
                      type="button"
                      className="nx-det-litem"
                      onClick={() => onItem(item)}
                    >
                      <span className="nx-det-litem-name">
                        <code>{item}</code>
                      </span>
                      <span className="nx-det-litem-go">→</span>
                    </button>
                  ) : (
                    <button
                      key={item}
                      type="button"
                      className="nx-det-litem"
                    >
                      <span className="nx-det-litem-name">
                        <code>{item}</code>
                      </span>
                    </button>
                  ),
                )
              )}
            </div>
          </>
        )
      ) : null}
    </div>
  );
}

export function AgentBrief({
  ui,
  name,
  backLabel,
  onBack,
}: {
  ui: NexusUi;
  name: string;
  /** TI-3: "← Members" from the thread pane; "← Chat" from the transcript.
   *  ABSENT when the brief is the arrival view (agent click opens the brief
   *  directly — a back button there would promise a place the user never
   *  was; Earl 2026-07-05). */
  backLabel?: string;
  onBack?: () => void;
}) {
  const snapshot = ui.store.getSnapshot();
  const member =
    snapshot.members.find((candidate) => candidate.name === name) ?? null;
  const harness = harnessKind(member?.agent);
  const [runtimes, setRuntimes] = useState<readonly NexusRuntime[] | null>(
    null,
  );
  const [model, setModel] = useState(() => agentModel(ui, member, null));
  const [modelMenu, setModelMenu] = useState(false);
  const [compacting, setCompacting] = useState<"idle" | "sent" | "failed">(
    "idle",
  );
  const menuRef = useRef<HTMLDivElement | null>(null);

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
  }, [name]);

  useEffect(() => {
    if (!modelMenu) return;
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setModelMenu(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [modelMenu]);

  const runtime =
    runtimes?.find((candidate) => candidate.presence === "online") ??
    runtimes?.[0] ??
    null;
  // An actual runtime-reported model beats the stored/stub chip value.
  useEffect(() => {
    const live = (runtime as { model?: string | null } | null)?.model;
    if (typeof live === "string" && live) setModel(live);
  }, [runtime]);
  const online = member?.presence === "online";
  const lastSeen = runtime?.lastHeartbeat ?? runtime?.startedAt ?? null;
  const threadsJoined: NexusThread[] = snapshot.threads.filter((thread) =>
    thread.members.includes(name),
  );
  const models = MODELS[harness] ?? null;

  const compact = async () => {
    // AB-6: the REAL compaction verb. The gateway runs the native operation
    // per harness (codex app-server `thread/compact/start`; headed PTY
    // sessions get the typed `/compact`) and errors loudly on transports
    // without one — never a literal "/compact" chat message the model just
    // reads (only claude-headed sessions ever interpreted that).
    setCompacting("idle");
    try {
      await ui.ctx.backend.invoke("compact", { name });
      setCompacting("sent");
    } catch (error) {
      ui.ctx.fail(`nexus.compact(${name})`, error);
      setCompacting("failed");
    }
  };

  // STUB sections (Earl's ruling): deterministic wire pools per agent until
  // the real feeds land (brief-data-spec.md maps each one). Process count
  // tracks presence like the wire: online agents look busy, offline idle.
  const caps = STUB_CAPS[harness] ?? STUB_CAPS.other!;
  const procSeed = stubSeed(`${name}p`);
  const stubProcesses = stubPick(
    STUB_PROCESSES,
    procSeed,
    online ? 1 + (procSeed % 4) : procSeed % 2,
  );
  const artifactSeed = stubSeed(`${name}a`);
  const stubArtifacts = stubPick(STUB_ARTIFACTS, artifactSeed, 2 + (artifactSeed % 4));

  return (
    <div className="nx-det" data-testid="nexus-agent-brief">
      {onBack && backLabel ? (
        <button type="button" className="nx-det-back" onClick={onBack}>
          ← {backLabel}
        </button>
      ) : null}
      <div className="nx-det-hero">
        <span className="nx-det-av">
          <Identicon name={name} />
        </span>
        <div className="nx-det-htext">
          <span className="nx-det-name">{name}</span>
          <span className="nx-det-sub">
            <HarnessBadge kind={member?.agent} />
            <span className="nx-det-model" ref={menuRef}>
              <button
                type="button"
                className="nx-model-btn"
                disabled={!models}
                onClick={() => setModelMenu((previous) => !previous)}
              >
                <code>{model}</code>
                {models ? <span className="nx-model-caret">▾</span> : null}
              </button>
              {modelMenu && models ? (
                <div className="nx-model-menu nx-menu-anchored">
                  <div className="nx-menu-head">Switch model</div>
                  {models.map((candidate) => (
                    <button
                      key={candidate}
                      type="button"
                      className={`nx-menu-item${candidate === model ? " on" : ""}`}
                      onClick={() => {
                        void ui.ctx.storage?.set(MODEL_KEY(name), candidate);
                        setModel(candidate);
                        setModelMenu(false);
                      }}
                    >
                      <code>{candidate}</code>
                      {candidate === model ? (
                        <span className="nx-menu-check">✓</span>
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </span>
          </span>
        </div>
      </div>
      <div className="nx-det-loc">
        <span className="nx-det-loc-row">
          <span className="k">session</span>
          <code>{shortSession(member?.sessionId ?? "")}</code>
        </span>
        <span className="nx-det-loc-row">
          <span className="k">folder</span>
          <code>{runtime?.cwd ?? "—"}</code>
        </span>
        <span className="nx-det-loc-row">
          <span className="k">transport</span>
          <code>{runtime?.transport ?? "—"}</code>
        </span>
      </div>
      <div className="nx-det-sect">
        <div className="nx-det-label">Activity</div>
        <div className="nx-det-sub">
          <span
            className={`nx-presence${online ? " nx-on" : ""}`}
            aria-hidden="true"
          />
          {online ? "online" : "offline"} · last seen {relTime(lastSeen)}
        </div>
        {member?.currentWork ? (
          <div className="nx-det-work">{member.currentWork}</div>
        ) : null}
      </div>
      <div className="nx-det-tiles">
        <div className="nx-det-tile">
          <span className="l">Threads joined</span>
          <span className="v">{threadsJoined.length}</span>
        </div>
        <div className="nx-det-tile">
          <span className="l">Runtimes</span>
          <span className="v">{runtimes ? runtimes.length : "…"}</span>
        </div>
      </div>
      <BriefSection label="Skills loaded" noun="skill" items={caps.skills} />
      <BriefSection label="Tools available" noun="tool" items={caps.tools} />
      <BriefSection label="MCP servers" noun="server" items={caps.mcps} />
      <BriefSection label="Running processes" noun="process" items={stubProcesses} />
      <BriefSection label="Artifacts" noun="artifact" items={stubArtifacts} />
      <BriefSection
        label="Threads joined"
        noun="thread"
        items={threadsJoined.map((thread) => `#${thread.name}`)}
        onItem={(item) => ui.openSideChat("thread", item.replace(/^#/, ""))}
      />
      <div className="nx-det-actions">
        <button
          type="button"
          className="nx-det-btn nx-det-btn-primary"
          onClick={() => void compact()}
        >
          {compacting === "sent"
            ? "Compaction started"
            : compacting === "failed"
              ? "Compact failed — retry"
              : "Compact session"}
        </button>
        <div className="nx-det-hint">
          Native compaction · {shortSession(member?.sessionId ?? "")}
        </div>
      </div>
    </div>
  );
}
