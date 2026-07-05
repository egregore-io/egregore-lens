import { useEffect, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type {
  SessionBriefAction,
  SessionBriefArtifact,
  SessionBriefArtifactGroup,
  SessionBriefContract,
  SessionBriefDetailCard,
  SessionBriefSection,
  SessionBriefTaskRow,
} from "./contract";
import "./session-brief.css";

type SessionBriefTab = "drilldown" | "tasks" | "session" | "details";

export function SessionBrief({
  contract,
  backLabel,
  onBack,
  testId = "session-brief",
}: {
  contract: SessionBriefContract;
  backLabel?: string;
  onBack?: () => void;
  testId?: string;
}) {
  const [tab, setTab] = useState<SessionBriefTab>("drilldown");
  const liveTaskCount =
    contract.tasks.subagents.filter((task) => task.live).length +
    contract.tasks.background.filter((task) => task.live).length;
  const artifactCount =
    contract.drilldown.latest.length +
    contract.drilldown.history.initial.reduce(
      (sum, group) => sum + group.artifacts.length,
      0,
    );
  const tabs: readonly {
    id: SessionBriefTab;
    label: string;
    count?: number;
  }[] = [
    { id: "drilldown", label: "Drill down", count: artifactCount },
    { id: "tasks", label: "Tasks", count: liveTaskCount },
    { id: "session", label: "Session" },
    { id: "details", label: "Details" },
  ];

  return (
    <section className="lens-session-brief" data-testid={testId}>
      {onBack && backLabel ? (
        <button
          type="button"
          className="lens-session-brief-back"
          onClick={onBack}
        >
          <span aria-hidden="true">←</span>
          {backLabel}
        </button>
      ) : null}
      <SessionBriefHero contract={contract} />
      <ContextStrip context={contract.context} />
      <div className="lens-session-brief-tabs" role="tablist">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className="lens-session-brief-tab"
            onClick={() => setTab(item.id)}
          >
            <span>{item.label}</span>
            {item.count ? (
              <span className="lens-session-brief-tab-count">
                {item.count}
              </span>
            ) : null}
          </button>
        ))}
      </div>
      <div className="lens-session-brief-body">
        {tab === "drilldown" ? (
          <DrilldownTab drilldown={contract.drilldown} />
        ) : tab === "tasks" ? (
          <TasksTab tasks={contract.tasks} />
        ) : tab === "session" ? (
          <SessionTab sections={contract.session} />
        ) : (
          <DetailsTab cards={contract.details} />
        )}
      </div>
    </section>
  );
}

function SessionBriefHero({ contract }: { contract: SessionBriefContract }) {
  const [modelOpen, setModelOpen] = useState(false);
  const [model, setModel] = useState(contract.hero.model.id);
  const modelOptions = contract.hero.model.options ?? [];

  useEffect(() => {
    setModel(contract.hero.model.id);
  }, [contract.hero.model.id]);

  const switchModel = async (next: string) => {
    setModel(next);
    setModelOpen(false);
    await contract.hero.model.onSwitch?.(next);
  };

  const provenance = (
    <ProvenanceMark
      logo={contract.hero.provenance.logo}
      title={contract.hero.provenance.title}
    />
  );

  return (
    <div className="lens-session-brief-hero">
      <SessionBriefAvatar avatar={contract.hero.avatar} />
      <div className="lens-session-brief-hero-text">
        <div className="lens-session-brief-name">{contract.hero.name}</div>
        <div
          className="lens-session-brief-status"
          data-state={contract.hero.status.state}
        >
          <span aria-hidden="true" />
          {contract.hero.status.label}
        </div>
        <MetaRow
          label="Model"
          value={
            <span className="lens-session-brief-model">
              <button
                type="button"
                className="lens-session-brief-model-button"
                disabled={!contract.hero.model.onSwitch || modelOptions.length === 0}
                onClick={() => setModelOpen((open) => !open)}
              >
                <code>{model}</code>
                {modelOptions.length > 0 ? <span aria-hidden="true">▾</span> : null}
              </button>
              {modelOpen && modelOptions.length > 0 ? (
                <span className="lens-session-brief-model-menu">
                  {modelOptions.map((option) => (
                    <button
                      key={option}
                      type="button"
                      className="lens-session-brief-model-option"
                      data-selected={option === model ? "true" : "false"}
                      onClick={() => void switchModel(option)}
                    >
                      <code>{option}</code>
                    </button>
                  ))}
                </span>
              ) : null}
            </span>
          }
        />
        <MetaRow label="Project" value={contract.hero.project ?? "—"} />
        <MetaRow label="Worktree" value={contract.hero.worktree ?? "—"} />
      </div>
      {contract.drilldown.harnessLink ? (
        <button
          type="button"
          className="lens-session-brief-provenance"
          title={contract.hero.provenance.title}
          onClick={contract.drilldown.harnessLink.open}
        >
          {provenance}
        </button>
      ) : (
        <div
          className="lens-session-brief-provenance"
          title={contract.hero.provenance.title}
        >
          {provenance}
        </div>
      )}
    </div>
  );
}

function MetaRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="lens-session-brief-meta-row">
      <span>{label}</span>
      <span>{value}</span>
    </div>
  );
}

function ContextStrip({ context }: { context: SessionBriefContract["context"] }) {
  const [compactState, setCompactState] = useState<"idle" | "busy" | "done">(
    "idle",
  );
  const pct = context.max > 0 ? Math.min(100, (context.used / context.max) * 100) : 0;
  const compact = async () => {
    if (!context.compact) return;
    setCompactState("busy");
    await context.compact();
    setCompactState("done");
  };

  return (
    <div
      className="lens-session-brief-context"
      data-warn={pct >= 80 ? "true" : "false"}
    >
      <div className="lens-session-brief-meter">
        <div className="lens-session-brief-meter-copy">
          <span>Context</span>
          <code>
            {formatTokens(context.used)} / {formatTokens(context.max)} ·{" "}
            {Math.round(pct)}%
          </code>
        </div>
        <div className="lens-session-brief-meter-track" aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </div>
      </div>
      <div className="lens-session-brief-total">
        <span>Total</span>
        <code>{formatTokens(context.total)}</code>
      </div>
      {context.compact ? (
        <button
          type="button"
          className="lens-session-brief-compact"
          disabled={compactState === "busy"}
          onClick={() => void compact()}
        >
          {compactState === "busy"
            ? "Compacting"
            : compactState === "done"
              ? "Compact sent"
              : "Compact"}
        </button>
      ) : null}
    </div>
  );
}

function DrilldownTab({
  drilldown,
}: {
  drilldown: SessionBriefContract["drilldown"];
}) {
  const [query, setQuery] = useState("");
  const [history, setHistory] = useState(drilldown.history.initial);
  const [results, setResults] = useState<readonly SessionBriefArtifact[] | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    void drilldown.history.load?.().then((loaded) => {
      if (!cancelled) setHistory(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [drilldown.history]);

  useEffect(() => {
    let cancelled = false;
    if (!query.trim()) {
      setResults(null);
      return () => {
        cancelled = true;
      };
    }
    void drilldown.search(query).then((matches) => {
      if (!cancelled) setResults(matches);
    });
    return () => {
      cancelled = true;
    };
  }, [query, drilldown]);

  const totalArtifacts =
    drilldown.history.total ??
    drilldown.latest.length +
      history.reduce((sum, group) => sum + group.artifacts.length, 0);

  return (
    <div className="lens-session-brief-panel">
      {drilldown.harnessLink ? (
        <button
          type="button"
          className="lens-session-brief-harness-link"
          onClick={drilldown.harnessLink.open}
        >
          {drilldown.harnessLink.label}
          <span aria-hidden="true">↗</span>
        </button>
      ) : null}
      {drilldown.live ? (
        <div className="lens-session-brief-live">
          <span aria-hidden="true" />
          {drilldown.live.label} · {elapsed(drilldown.live.startedAt)}
        </div>
      ) : null}
      <SectionTitle label="Latest reply" count={drilldown.latest.length} />
      <ArtifactList artifacts={drilldown.latest} empty="No fresh artifacts." />
      <input
        className="lens-session-brief-search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={`Search ${totalArtifacts} session artifacts…`}
      />
      {results ? (
        <>
          <SectionTitle label="Search results" count={results.length} />
          <ArtifactList artifacts={results} empty="No matching artifacts." />
        </>
      ) : (
        <ArtifactHistory groups={history} />
      )}
    </div>
  );
}

function ArtifactHistory({
  groups,
}: {
  groups: readonly SessionBriefArtifactGroup[];
}) {
  if (groups.length === 0) {
    return <div className="lens-session-brief-empty">No earlier artifacts.</div>;
  }
  return (
    <div className="lens-session-brief-history">
      {groups.map((group) => (
        <div key={group.id} className="lens-session-brief-history-group">
          <SectionTitle label={group.label} count={group.artifacts.length} />
          <ArtifactList artifacts={group.artifacts} empty="No artifacts." />
        </div>
      ))}
    </div>
  );
}

function ArtifactList({
  artifacts,
  empty,
}: {
  artifacts: readonly SessionBriefArtifact[];
  empty: string;
}) {
  if (artifacts.length === 0) {
    return <div className="lens-session-brief-empty">{empty}</div>;
  }
  return (
    <div className="lens-session-brief-artifacts">
      {artifacts.map((artifact) => {
        const run = artifact.actions[artifact.actions.primary];
        return (
          <div key={artifact.id} className="lens-session-brief-artifact">
            <span className="lens-session-brief-artifact-kind">
              {artifact.kind.toUpperCase()}
            </span>
            <span className="lens-session-brief-artifact-main">
              <code>{artifact.name}</code>
              <span>
                {artifact.sub ?? "artifact"}
                {artifact.turn != null ? ` · turn ${artifact.turn}` : ""}
              </span>
            </span>
            <button
              type="button"
              className="lens-session-brief-row-action"
              disabled={!run}
              onClick={run}
            >
              {artifact.actions.primary}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function TasksTab({
  tasks,
}: {
  tasks: SessionBriefContract["tasks"];
}) {
  return (
    <div className="lens-session-brief-panel">
      <TaskSection label="Subagents" rows={tasks.subagents} />
      <TaskSection label="Background tasks" rows={tasks.background} />
    </div>
  );
}

function TaskSection({
  label,
  rows,
}: {
  label: string;
  rows: readonly SessionBriefTaskRow[];
}) {
  const live = rows.filter((row) => row.live);
  return (
    <div className="lens-session-brief-task-section">
      <SectionTitle label={label} count={live.length} />
      {rows.length === 0 ? (
        <div className="lens-session-brief-empty">Nothing running.</div>
      ) : (
        <div className="lens-session-brief-task-list">
          {rows.map((row) => (
            <div
              key={row.id}
              className="lens-session-brief-task-row"
              data-live={row.live ? "true" : "false"}
            >
              <span className="lens-session-brief-task-dot" aria-hidden="true" />
              <button
                type="button"
                className="lens-session-brief-task-main"
                onClick={row.open}
              >
                <strong>{row.label}</strong>
                <span>
                  {row.detail ?? "task"} ·{" "}
                  {row.live ? elapsed(row.startedAt) : duration(row.durationMs)}
                  {row.turn != null ? ` · turn ${row.turn}` : ""}
                </span>
              </button>
              {row.live && row.stop ? (
                <InlineAction action={{ label: "Stop", run: row.stop, tone: "warn" }} />
              ) : !row.live && row.restart ? (
                <InlineAction action={{ label: "Restart", run: row.restart }} />
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SessionTab({
  sections,
}: {
  sections: readonly SessionBriefSection[];
}) {
  const visible = sections.filter((section) =>
    section.kind === "chips"
      ? section.items.length > 0 || section.id === "tools"
      : section.kind === "skills"
        ? section.items.length > 0
        : section.ops.length > 0 || section.granted.length > 0,
  );
  if (visible.length === 0) {
    return (
      <div className="lens-session-brief-panel">
        <div className="lens-session-brief-empty">No session capabilities.</div>
      </div>
    );
  }
  return (
    <div className="lens-session-brief-panel">
      {visible.map((section) => (
        <SessionSectionView key={sectionId(section)} section={section} />
      ))}
    </div>
  );
}

function SessionSectionView({ section }: { section: SessionBriefSection }) {
  if (section.kind === "chips") {
    return (
      <div className="lens-session-brief-section">
        <SectionTitle label={section.label} count={section.items.length} />
        {section.items.length === 0 ? (
          <div className="lens-session-brief-empty">No tools reported.</div>
        ) : (
          <div className="lens-session-brief-chip-list">
            {section.items.map((item) => (
              <span
                key={item.name}
                className="lens-session-brief-chip"
                data-on={item.on ? "true" : "false"}
              >
                {item.name}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }
  if (section.kind === "skills") {
    return (
      <div className="lens-session-brief-section">
        <SectionTitle
          label={section.label ?? "Skills"}
          count={section.items.length}
        />
        <div className="lens-session-brief-skill-list">
          {section.items.map((item) => (
            <div key={item.path} className="lens-session-brief-skill-row">
              <span
                className="lens-session-brief-skill-dot"
                data-active={item.active ? "true" : "false"}
              />
              <span className="lens-session-brief-skill-main">
                <strong>{item.name}</strong>
                <code>{item.path}</code>
              </span>
              <button type="button" onClick={item.goTo}>
                Go to
              </button>
              <button
                type="button"
                onClick={() => void item.setActive(!item.active)}
              >
                {item.active ? "Deactivate" : "Activate"}
              </button>
            </div>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="lens-session-brief-section">
      <SectionTitle label={section.label ?? "System control"} />
      <div className="lens-session-brief-chip-list">
        {[...section.ops, ...section.granted].map((item) => (
          <span key={item} className="lens-session-brief-chip">
            {item}
          </span>
        ))}
      </div>
      {section.activeRequest ? (
        <div className="lens-session-brief-request">
          <strong>{section.activeRequest.label}</strong>
          <span>{section.activeRequest.detail}</span>
        </div>
      ) : null}
    </div>
  );
}

function DetailsTab({
  cards,
}: {
  cards: readonly SessionBriefDetailCard[];
}) {
  return (
    <div className="lens-session-brief-panel">
      {cards.length === 0 ? (
        <div className="lens-session-brief-empty">No runtime details.</div>
      ) : (
        cards.map((card) => <DetailCardView key={card.id} card={card} />)
      )}
    </div>
  );
}

function DetailCardView({ card }: { card: SessionBriefDetailCard }) {
  return (
    <div className="lens-session-brief-detail-card" data-tone={card.tone ?? "normal"}>
      <SectionTitle label={card.title} />
      <div className="lens-session-brief-detail-rows">
        {card.rows.map((row) => (
          <div key={row.label} className="lens-session-brief-detail-row">
            <span>{row.label}</span>
            <span>
              <Value value={row.value} mono={row.mono} />
              {row.action ? <InlineAction action={row.action} /> : null}
            </span>
          </div>
        ))}
      </div>
      {card.actions?.length ? (
        <div className="lens-session-brief-detail-actions">
          {card.actions.map((action) => (
            <InlineAction key={action.label} action={action} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function InlineAction({ action }: { action: SessionBriefAction }) {
  return (
    <button
      type="button"
      className="lens-session-brief-inline-action"
      data-tone={action.tone ?? "normal"}
      onClick={(event) => {
        event.stopPropagation();
        void action.run();
      }}
    >
      {action.label}
    </button>
  );
}

function SectionTitle({ label, count }: { label: string; count?: number }) {
  return (
    <div className="lens-session-brief-section-title">
      <span>{label}</span>
      {count != null ? <span>{count}</span> : null}
    </div>
  );
}

function SessionBriefAvatar({
  avatar,
}: {
  avatar: SessionBriefContract["hero"]["avatar"];
}) {
  if (avatar.kind === "profile-glyph") {
    return (
      <span className="lens-session-brief-avatar" data-kind="profile-glyph">
        {initials(avatar.seed)}
      </span>
    );
  }
  const marks = identiconMarks(avatar.seed);
  return (
    <span
      className="lens-session-brief-avatar"
      data-kind="identicon"
      style={
        {
          "--brief-avatar-hue": `${hashNumber(avatar.seed) % 360}deg`,
        } as CSSProperties
      }
    >
      {marks.map((on, index) => (
        <span key={index} data-on={on ? "true" : "false"} />
      ))}
    </span>
  );
}

function ProvenanceMark({
  logo,
  title,
}: {
  logo: SessionBriefContract["hero"]["provenance"]["logo"];
  title: string;
}) {
  if (logo.kind === "image") {
    return <img src={logo.src} alt={logo.alt || title} />;
  }
  return <span aria-hidden="true">{logo.value}</span>;
}

function Value({
  value,
  mono,
}: {
  value: string | number | boolean | null | undefined;
  mono?: boolean;
}) {
  const text =
    value == null ? "—" : typeof value === "boolean" ? String(value) : value;
  return mono ? <code>{text}</code> : <span>{text}</span>;
}

function sectionId(section: SessionBriefSection): string {
  if (section.kind === "system-control") return section.id ?? "system-control";
  if (section.kind === "skills") return section.id ?? "skills";
  return section.id;
}

function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function elapsed(startedAt: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.round(minutes / 60)}h`;
}

function duration(value: number | undefined): string {
  if (value == null) return "done";
  const seconds = Math.max(0, Math.round(value / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.round(minutes / 60)}h`;
}

function initials(seed: string): string {
  const parts = seed.trim().split(/\s+/).filter(Boolean);
  const value = parts.length > 1
    ? `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`
    : seed.slice(0, 2);
  return value.toUpperCase() || "EG";
}

function identiconMarks(seed: string): boolean[] {
  const hash = hashNumber(seed);
  return Array.from({ length: 9 }, (_, index) => ((hash >> index) & 1) === 1);
}

function hashNumber(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}
