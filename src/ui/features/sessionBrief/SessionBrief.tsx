import { useEffect, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";
import type {
  SessionBriefAction,
  SessionBriefArtifact,
  SessionBriefArtifactGroup,
  SessionBriefContract,
  SessionBriefDetailCard,
  SessionBriefDetailRow,
  SessionBriefScaffold,
  SessionBriefSection,
  SessionBriefTaskRow,
} from "./contract";
import "./session-brief.css";

type SessionBriefTab = "drilldown" | "tasks" | "session" | "details";

// Shared session-brief renderer (wire: internal/design/session-brief-core.html).
// Wire-fidelity rules this file owns:
// - Drill down counts the LATEST tray (not all history); artifacts render as
//   glyph cards inside a LATEST REPLY tray with the live turn row in its head.
// - Session/Tasks sections are collapsible folds with "n live · n done" counts.
// - Scaffold chips drill into a per-scaffold page (design C): config, context
//   size, tools with descriptions + storage sources, live state.
// - Context strip shows "not reported" when a lane has no real numbers —
//   lanes must never invent usage (stub pools are wire-harness only).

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
  const [scaffold, setScaffold] = useState<SessionBriefScaffold | null>(null);
  const liveTaskCount =
    contract.tasks.subagents.filter((task) => task.live).length +
    contract.tasks.background.filter((task) => task.live).length;
  const tabs: readonly {
    id: SessionBriefTab;
    label: string;
    count?: number;
  }[] = [
    { id: "drilldown", label: "Drill down", count: contract.drilldown.latest.length },
    { id: "tasks", label: "Tasks", count: liveTaskCount },
    { id: "session", label: "Session" },
    { id: "details", label: "Details" },
  ];

  if (scaffold) {
    return (
      <section className="lens-session-brief" data-testid={testId}>
        <ScaffoldDrillIn scaffold={scaffold} onBack={() => setScaffold(null)} />
      </section>
    );
  }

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
          <SessionTab sections={contract.session} onOpenScaffold={setScaffold} />
        ) : (
          <DetailsTab cards={contract.details} />
        )}
      </div>
    </section>
  );
}

function SessionBriefHero({ contract }: { contract: SessionBriefContract }) {
  const modelOptions = contract.hero.model.options ?? [];
  const canSwitch =
    Boolean(contract.hero.model.onSwitch) && modelOptions.length > 0;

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
            canSwitch ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="lens-session-brief-model-button"
                  >
                    <code>{contract.hero.model.id}</code>
                    <span aria-hidden="true">▾</span>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {modelOptions.map((option) => (
                    <DropdownMenuItem
                      key={option}
                      onSelect={() =>
                        void contract.hero.model.onSwitch?.(option)
                      }
                    >
                      <code>{option}</code>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <code>{contract.hero.model.id}</code>
            )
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
  const reported = context.used != null && context.max != null && context.max > 0;
  const pct = reported
    ? Math.min(100, (context.used! / context.max!) * 100)
    : 0;
  const compact = async () => {
    if (!context.compact) return;
    setCompactState("busy");
    await context.compact();
    setCompactState("done");
  };

  return (
    <div
      className="lens-session-brief-context"
      data-warn={reported && pct >= 80 ? "true" : "false"}
      data-reported={reported ? "true" : "false"}
    >
      <div className="lens-session-brief-meter">
        <div className="lens-session-brief-meter-copy">
          <span>Context</span>
          {reported ? (
            <code>
              {formatTokens(context.used!)} / {formatTokens(context.max!)} ·{" "}
              {Math.round(pct)}%
            </code>
          ) : (
            <code className="lens-session-brief-unreported">not reported</code>
          )}
        </div>
        <div className="lens-session-brief-meter-track" aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </div>
      </div>
      {context.total != null ? (
        <div className="lens-session-brief-total">
          <span>Total</span>
          <code>{formatTokens(context.total)}</code>
        </div>
      ) : null}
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

  const shown =
    drilldown.latest.length +
    history.reduce((sum, group) => sum + group.artifacts.length, 0);
  const totalArtifacts = drilldown.history.total ?? shown;
  const moreCount = Math.max(0, totalArtifacts - shown);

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
      <div className="lens-session-brief-current">
        <div className="lens-session-brief-current-head">
          <span
            className="lens-session-brief-livedot"
            data-live={drilldown.live ? "true" : "false"}
            aria-hidden="true"
          />
          <span>Latest reply</span>
          {drilldown.latest.length > 0 ? (
            <span className="lens-session-brief-current-count">
              {drilldown.latest.length}
            </span>
          ) : null}
        </div>
        {drilldown.live ? (
          <div className="lens-session-brief-live">
            {drilldown.live.label}
            {drilldown.live.startedAt != null ? (
              <span>{elapsed(drilldown.live.startedAt)}</span>
            ) : null}
          </div>
        ) : null}
        <ArtifactList artifacts={drilldown.latest} empty="No fresh artifacts." />
      </div>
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
        <>
          <ArtifactHistory groups={history} />
          {moreCount > 0 ? (
            <div className="lens-session-brief-more">
              + {moreCount} more — search to find them
            </div>
          ) : null}
        </>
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
            {artifact.actions.reveal ? (
              <button
                type="button"
                className="lens-session-brief-row-action"
                onClick={artifact.actions.reveal}
              >
                Reveal
              </button>
            ) : null}
            <button
              type="button"
              className="lens-session-brief-row-action"
              data-primary="true"
              disabled={!run}
              onClick={run}
            >
              {capitalize(artifact.actions.primary)}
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
  const done = rows.length - live.length;
  const ordered = [...live, ...rows.filter((row) => !row.live)];
  return (
    <Fold
      label={label}
      count={
        rows.length === 0
          ? undefined
          : `${live.length} live${done > 0 ? ` · ${done} done` : ""}`
      }
    >
      {rows.length === 0 ? (
        <div className="lens-session-brief-empty">Nothing running.</div>
      ) : (
        <div className="lens-session-brief-task-list">
          {ordered.map((row) => (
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
    </Fold>
  );
}

function SessionTab({
  sections,
  onOpenScaffold,
}: {
  sections: readonly SessionBriefSection[];
  onOpenScaffold: (scaffold: SessionBriefScaffold) => void;
}) {
  const visible = sections.filter((section) =>
    section.kind === "chips"
      ? section.items.length > 0 || section.id === "tools"
      : section.kind === "skills"
        ? section.items.length > 0
        : section.kind === "scaffolds"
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
        <SessionSectionView
          key={sectionId(section)}
          section={section}
          onOpenScaffold={onOpenScaffold}
        />
      ))}
    </div>
  );
}

function SessionSectionView({
  section,
  onOpenScaffold,
}: {
  section: SessionBriefSection;
  onOpenScaffold: (scaffold: SessionBriefScaffold) => void;
}) {
  if (section.kind === "chips") {
    return (
      <Fold label={section.label} count={section.items.length}>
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
      </Fold>
    );
  }
  if (section.kind === "skills") {
    return (
      <Fold label={section.label ?? "Skills"} count={section.items.length}>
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
      </Fold>
    );
  }
  if (section.kind === "scaffolds") {
    return (
      <Fold label={section.label ?? "Scaffolds"} count={section.items.length}>
        <div className="lens-session-brief-chip-list">
          {section.items.map((item) => (
            <button
              key={item.key}
              type="button"
              className="lens-session-brief-chip"
              data-on={item.on === false ? "false" : "true"}
              data-scaffold={item.key}
              onClick={() => onOpenScaffold(item)}
            >
              {item.key}
            </button>
          ))}
        </div>
        <div className="lens-session-brief-note">
          Click a scaffold for its running config, tools, and context size.
        </div>
      </Fold>
    );
  }
  return (
    <Fold
      label={section.label ?? "System control"}
      count={section.ops.length ? `${section.ops.length} ops` : undefined}
    >
      <div className="lens-session-brief-chip-list">
        {section.ops.map((item) => (
          <span key={item} className="lens-session-brief-chip" data-on="true">
            {item}
          </span>
        ))}
      </div>
      {section.granted.length > 0 ? (
        <div className="lens-session-brief-note">
          granted: {section.granted.join(" · ")}
        </div>
      ) : null}
      {section.activeRequest ? (
        <div className="lens-session-brief-request">
          <strong>{section.activeRequest.label}</strong>
          <span>{section.activeRequest.detail}</span>
        </div>
      ) : null}
    </Fold>
  );
}

/** Per-scaffold drill-in page (wire design C). */
function ScaffoldDrillIn({
  scaffold,
  onBack,
}: {
  scaffold: SessionBriefScaffold;
  onBack: () => void;
}) {
  const ctx = scaffold.context;
  const pct =
    ctx && ctx.limit > 0 ? Math.min(100, (ctx.used / ctx.limit) * 100) : 0;
  return (
    <div
      className="lens-session-brief-panel lens-session-brief-scaffold"
      data-testid="session-brief-scaffold"
    >
      <button
        type="button"
        className="lens-session-brief-back"
        onClick={onBack}
      >
        <span aria-hidden="true">←</span>
        Session
      </button>
      <div className="lens-session-brief-detail-card">
        <div className="lens-session-brief-card-head">
          <strong>{scaffold.key}</strong>
          <span>{scaffold.tag}</span>
        </div>
        {scaffold.about ? (
          <div className="lens-session-brief-detail-row">
            <span>About</span>
            <span>
              {scaffold.about.text}
              {scaffold.about.source ? (
                <code className="lens-session-brief-source">
                  {scaffold.about.source}
                </code>
              ) : null}
              {scaffold.about.view ? (
                <InlineAction
                  action={{ label: "View", run: scaffold.about.view }}
                />
              ) : null}
            </span>
          </div>
        ) : null}
        <DetailRows rows={scaffold.config} />
      </div>
      {ctx ? (
        <div
          className="lens-session-brief-detail-card"
          data-tone={pct >= 80 ? "warn" : "normal"}
        >
          <div className="lens-session-brief-card-head">
            <strong>Context</strong>
            <span>{ctx.note ?? "token_usage() · live"}</span>
          </div>
          <div className="lens-session-brief-meter">
            <div className="lens-session-brief-meter-copy">
              <code>
                {formatTokens(ctx.used)} / {formatTokens(ctx.limit)} ·{" "}
                {Math.round(pct)}%
              </code>
            </div>
            <div className="lens-session-brief-meter-track" aria-hidden="true">
              <span style={{ width: `${pct}%` }} />
            </div>
          </div>
          <div className="lens-session-brief-note">
            limit {formatTokens(ctx.limit)} · warns at 80%
          </div>
        </div>
      ) : null}
      <div className="lens-session-brief-detail-card">
        <div className="lens-session-brief-card-head">
          <strong>Tools</strong>
          <span>{scaffold.tools.length}</span>
        </div>
        {scaffold.tools.length === 0 ? (
          <div className="lens-session-brief-empty">No tools reported.</div>
        ) : (
          scaffold.tools.map((tool) => (
            <div key={tool.name} className="lens-session-brief-detail-row">
              <span>
                <code>{tool.name}</code>
              </span>
              <span>
                {tool.description}
                <code className="lens-session-brief-source">
                  {[
                    tool.uses != null ? `${tool.uses}×` : null,
                    tool.source,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </code>
                {tool.view ? (
                  <InlineAction action={{ label: "View", run: tool.view }} />
                ) : null}
              </span>
            </div>
          ))
        )}
      </div>
      {scaffold.liveState && scaffold.liveState.length > 0 ? (
        <div className="lens-session-brief-detail-card">
          <div className="lens-session-brief-card-head">
            <strong>Live state</strong>
            <span>current</span>
          </div>
          <DetailRows rows={scaffold.liveState} />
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
      <DetailRows rows={card.rows} />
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

function DetailRows({ rows }: { rows: readonly SessionBriefDetailRow[] }) {
  return (
    <div className="lens-session-brief-detail-rows">
      {rows.map((row) => (
        <div key={row.label} className="lens-session-brief-detail-row">
          <span>{row.label}</span>
          <span>
            <Value value={row.value} mono={row.mono} />
            {row.action ? <InlineAction action={row.action} /> : null}
          </span>
        </div>
      ))}
    </div>
  );
}

function Fold({
  label,
  count,
  children,
}: {
  label: string;
  count?: number | string;
  children: ReactNode;
}) {
  return (
    <details className="lens-session-brief-fold" open>
      <summary>
        <span className="lens-session-brief-fold-chev" aria-hidden="true">
          ▶
        </span>
        <span>{label}</span>
        {count != null && count !== "" ? (
          <span className="lens-session-brief-fold-count">{count}</span>
        ) : null}
      </summary>
      <div className="lens-session-brief-fold-body">{children}</div>
    </details>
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
  if (section.kind === "scaffolds") return section.id ?? "scaffolds";
  return section.id;
}

function capitalize(value: string): string {
  return value.length > 0 ? value[0]!.toUpperCase() + value.slice(1) : value;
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
