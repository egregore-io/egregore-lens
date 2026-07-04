// Agent brief (AB-1..AB-7, Threads & Agents route spec) — the inspector
// drill-in for a single agent. Markup ports the wire reference
// (internal/threads-agents-route/wire/variants/nexus-threads.html, agent
// detail renderer); DATA is real runtime state only (spec grounding
// constraint #1): roster member + per-agent runtimes + threads joined.
// Capability sections the gateway cannot ground (skills/tools/MCP/processes/
// artifacts) render the AB-2 searchable/foldable shell with an HONEST
// unavailable state — never the wire's invented pools.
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
  /** TI-3: "← Members" from the thread pane; the side chat uses "← Chat". */
  backLabel: string;
  onBack: () => void;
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
    // AB-6 grounded in the REAL prompt-inject verb: "/compact" lands as a
    // turn in the agent's session and the harness CLI performs compaction.
    setCompacting("idle");
    try {
      await ui.ctx.backend.invoke("prompt", { name, message: "/compact" });
      setCompacting("sent");
    } catch (error) {
      ui.ctx.fail(`nexus.compact(${name})`, error);
      setCompacting("failed");
    }
  };

  const gatewayAsk =
    "Not carried by the nexus gateway yet — lands with the capability feed.";

  return (
    <div className="nx-det" data-testid="nexus-agent-brief">
      <button type="button" className="nx-det-back" onClick={onBack}>
        ← {backLabel}
      </button>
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
      <BriefSection label="Skills loaded" noun="skill" items={[]} unavailable={gatewayAsk} />
      <BriefSection label="Tools available" noun="tool" items={[]} unavailable={gatewayAsk} />
      <BriefSection label="MCP servers" noun="server" items={[]} unavailable={gatewayAsk} />
      <BriefSection label="Running processes" noun="process" items={[]} unavailable={gatewayAsk} />
      <BriefSection label="Artifacts" noun="artifact" items={[]} unavailable={gatewayAsk} />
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
            ? "Compact requested"
            : compacting === "failed"
              ? "Compact failed — retry"
              : "Compact session"}
        </button>
        <div className="nx-det-hint">
          Injects /compact into the session · {shortSession(member?.sessionId ?? "")}
        </div>
      </div>
    </div>
  );
}
