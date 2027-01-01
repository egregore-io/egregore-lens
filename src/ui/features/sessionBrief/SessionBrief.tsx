import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import { formatSubagentElapsed } from "@/ui/features/subagents";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Meter,
  Disclosure,
} from "@/ui/design/primitives";
import { Chip, EmptyState, SectionHeader, TabStrip } from "@/ui/design/patterns";
import type {
  SessionBriefAction,
  SessionBriefArtifact,
  SessionBriefArtifactGroup,
  SessionBriefContract,
  SessionBriefDetailCard,
  SessionBriefDetailRow,
  SessionBriefMemberRow,
  SessionBriefStorageRow,
  SessionBriefScaffold,
  SessionBriefSection,
  SessionBriefTaskRow,
} from "./contract";
import "./session-brief.css";
import { TelemetrySummary } from "./TelemetrySummary";

type SessionBriefTab = "drilldown" | "tasks" | "session" | "details";

// Shared session-brief renderer — ONE-TO-ONE with the wire
// (the design notes), composed from
// base primitives: TabStrip (tabs), Meter (context/scaffold gauges),
// Disclosure (capability/task folds), Chip (capability chips), Button
// (every action), Input (artifact search), EmptyState, DropdownMenu (model
// switch + skill actions). The feature owns layout only — no hand-rolled
// interactive atoms. Lanes must never invent data — unreported renders as
// unreported.

export function SessionBrief({
  contract,
  backLabel,
  onBack,
  initialTab,
  testId = "session-brief",
}: {
  contract: SessionBriefContract;
  backLabel?: string;
  onBack?: () => void;
  initialTab?: SessionBriefTab;
  testId?: string;
}) {
  const [tab, setTab] = useState<SessionBriefTab>(initialTab ?? "drilldown");
  const [scaffold, setScaffold] = useState<SessionBriefScaffold | null>(null);
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);
  const liveSubagents = !contract.members
    ? contract.tasks.subagents.filter((task) => task.live)
    : [];
  const nonLiveTaskCount =
    contract.tasks.subagents.filter((task) => !task.live).length +
    contract.tasks.background.length;
  const showLiveTurnCard = !contract.members;
  const hasTasksTab = Boolean(contract.members) || nonLiveTaskCount > 0;
  const tabTwoLabel = contract.members ? "Members" : "Tasks";
  const tabTwoCount = contract.members
    ? contract.members.rows.length
    : nonLiveTaskCount;
  const tabItems = [
    {
      id: "drilldown",
      label: (
        <TabLabel label="Artifacts" count={contract.drilldown.latest.length} />
      ),
    },
    ...(hasTasksTab
      ? [{ id: "tasks", label: <TabLabel label={tabTwoLabel} count={tabTwoCount} /> }]
      : []),
    { id: "details", label: <TabLabel label="Details" /> },
    { id: "session", label: <TabLabel label="Session" /> },
  ];
  const compactFn =
    contract.context.kind !== "traffic" ? contract.context.compact : undefined;
  const compactStateProp =
    contract.context.kind !== "traffic" ? contract.context.compactState : undefined;
  const compactTitleProp =
    contract.context.kind !== "traffic" ? contract.context.compactTitle : undefined;

  if (scaffold) {
    return (
      <section className="lens-session-brief" data-testid={testId}>
        <ScaffoldDrillIn scaffold={scaffold} onBack={() => setScaffold(null)} />
      </section>
    );
  }

  return (
    <section
      className="lens-session-brief"
      data-tab={tab}
      data-testid={testId}
    >
      {onBack && backLabel ? (
        <div className="lens-brief-tbar">
          <Button variant="outline" size="sm" onClick={onBack}>
            ← {backLabel}
          </Button>
          <span className="lens-brief-tbar-sub">session brief</span>
        </div>
      ) : null}
      <div className="lens-brief-body">
        <SessionBriefHero contract={contract} />
        {contract.telemetry ? (
          <TelemetrySummary
            telemetry={contract.telemetry}
            onCompact={compactFn}
            compactState={compactStateProp}
            compactTitle={compactTitleProp}
          />
        ) : (
          <ContextStrip context={contract.context} />
        )}
        {showLiveTurnCard ? (
          <LiveTurnCard
            live={contract.drilldown.live}
            subagents={liveSubagents}
          />
        ) : null}
        <TabStrip
          className="lens-brief-tabs"
          activeId={tab}
          items={tabItems}
          onSelect={(id) => setTab(id as SessionBriefTab)}
        />
        {tab === "drilldown" ? (
          <DrilldownTab
            drilldown={contract.drilldown}
            hideLiveHeader={showLiveTurnCard}
          />
        ) : tab === "tasks" && contract.members ? (
          <MembersTab members={contract.members} />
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

function TabLabel({ label, count }: { label: string; count?: number }) {
  return (
    <>
      {label}
      {count ? <span className="lens-brief-n">{count}</span> : null}
    </>
  );
}

function LiveTurnCard({
  live,
  subagents,
}: {
  live?: SessionBriefContract["drilldown"]["live"];
  subagents: readonly SessionBriefTaskRow[];
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (subagents.length === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [subagents.length]);

  const active = Boolean(live || subagents.length > 0);
  return (
    <section
      className="lens-brief-live-card"
      data-live={active ? "true" : "false"}
      data-testid="session-brief-live-turn"
      aria-label="Live turn"
    >
      <div className="lens-brief-live-head">
        <span className="lens-brief-live-title">Live turn</span>
        {live?.turnNumber != null ? (
          <span className="lens-brief-live-turn-num">{`Turn ${live.turnNumber}`}</span>
        ) : null}
      </div>
      <div className="lens-brief-live-status">
        <span
          className="lens-brief-livedot"
          data-live={active ? "true" : "false"}
          aria-hidden="true"
        />
        <span className="lens-brief-live-label">
          {live?.label ?? (subagents.length > 0 ? "Running subagents" : "Quiet")}
        </span>
      </div>
      {subagents.length > 0 ? (
        <div className="lens-brief-live-subagents" data-testid="session-brief-live-subagents">
          {subagents.map((row) => {
            const expanded = expandedId === row.id;
            return (
              <div key={row.id} className="lens-brief-live-subagent">
                <button
                  type="button"
                  className="lens-brief-live-subagent-btn"
                  aria-expanded={expanded}
                  onClick={() => setExpandedId((prev) => (prev === row.id ? null : row.id))}
                >
                  <span className="lens-brief-livedot" data-live="true" aria-hidden="true" />
                  <span className="lens-brief-live-subagent-name">{row.label}</span>
                  {row.model ? (
                    <span className="lens-brief-live-subagent-role">{row.model}</span>
                  ) : null}
                  <span className="lens-brief-live-subagent-elapsed">
                    {formatSubagentElapsed(row.startedAt, nowMs)}
                  </span>
                </button>
                {expanded ? (
                  <div className="lens-brief-live-subagent-detail">
                    {row.detail ? (
                      <div className="lens-brief-live-subagent-task">{row.detail}</div>
                    ) : (
                      <div className="lens-brief-live-subagent-task">Active subagent task</div>
                    )}
                    {row.stop ? (
                      <Button variant="outline" size="xs" onClick={() => void row.stop!()}>
                        Stop
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

// --- hero (wire .hero) ------------------------------------------------------

function SessionBriefHero({ contract }: { contract: SessionBriefContract }) {
  const model = contract.hero.model;
  const modelOptions = model?.options ?? [];
  const canSwitch = Boolean(model?.onSwitch) && modelOptions.length > 0;

  const provenance = (
    <ProvenanceMark
      logo={contract.hero.provenance.logo}
      title={contract.hero.provenance.title}
    />
  );

  return (
    <div className="lens-brief-hero">
      <SessionBriefAvatar avatar={contract.hero.avatar} />
      <div className="lens-brief-hero-stack">
        <div className="lens-brief-hero-l1">
          <span className="lens-brief-hero-name">{contract.hero.name}</span>
          <span
            className="lens-brief-hero-status"
            title={contract.hero.status.title ?? contract.hero.status.label}
          >
            <span
              className="lens-brief-dot"
              data-state={contract.hero.status.state}
              aria-hidden="true"
            />
            {contract.hero.status.label}
          </span>
        </div>
        <div className="lens-brief-hero-meta">
          {contract.hero.role || contract.hero.provenance.title ? (
            <span className="lens-brief-meta-row lens-brief-hero-subline">
              {contract.hero.role ? <span>{contract.hero.role}</span> : null}
              {contract.hero.role && contract.hero.provenance.title ? (
                <span aria-hidden="true">·</span>
              ) : null}
              {contract.hero.provenance.title ? (
                <span>{contract.hero.provenance.title}</span>
              ) : null}
            </span>
          ) : null}
          {model ? (
            <span className="lens-brief-meta-row">
              <span className="lens-brief-k">Model</span>
              {canSwitch ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="link" size="xs" className="lens-brief-model-act">
                      <code>{model.id} ▾</code>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    {modelOptions.map((option) => (
                      <DropdownMenuItem
                        key={option}
                        onSelect={() => void model.onSwitch?.(option)}
                      >
                        <code>{option}</code>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                // lens-id-allow: model identifier recognized by users
                <code>{model.id}</code>
              )}
            </span>
          ) : null}
          {contract.hero.project != null ? (
            <span className="lens-brief-meta-row">
              <span className="lens-brief-k">Project</span>
              <span>{contract.hero.project}</span>
            </span>
          ) : null}
          {contract.hero.worktree != null ? (
            <span className="lens-brief-meta-row">
              <span className="lens-brief-k">Worktree</span>
              <code>{contract.hero.worktree}</code>
            </span>
          ) : null}
          {contract.hero.meta?.map((row) => (
            <span key={row.label} className="lens-brief-meta-row">
              <span className="lens-brief-k">{row.label}</span>
              {row.mono ? <code>{row.value}</code> : <span>{row.value}</span>}
            </span>
          ))}
        </div>
      </div>
      {contract.drilldown.harnessLink ? (
        <button
          type="button"
          className="lens-brief-hero-mark"
          title={contract.hero.provenance.title}
          onClick={contract.drilldown.harnessLink.open}
        >
          {provenance}
        </button>
      ) : (
        <div
          className="lens-brief-hero-mark"
          title={contract.hero.provenance.title}
        >
          {provenance}
        </div>
      )}
    </div>
  );
}

// --- context strip (wire .ctxbar — ONE row) ---------------------------------

function ContextStrip({ context, actionsOnly = false }: { context: SessionBriefContract["context"]; actionsOnly?: boolean }) {
  const [compactState, setCompactState] = useState<"idle" | "busy" | "done" | "uncertain">(
    "idle",
  );
  const compactStateProp = context.kind !== "traffic" ? context.compactState : undefined;
  const compactTitleProp = context.kind !== "traffic" ? context.compactTitle : undefined;
  useEffect(() => {
    if (compactStateProp === "uncertain") {
      setCompactState("uncertain");
    } else if (compactStateProp === "busy") {
      setCompactState("busy");
    } else {
      setCompactState((prev) =>
        prev === "uncertain" || prev === "busy" ? "idle" : prev,
      );
    }
  }, [compactStateProp]);
  const effectiveCompactState =
    compactStateProp === "uncertain"
      ? "uncertain"
      : compactStateProp === "busy"
        ? "busy"
        : compactState;
  if (context.kind === "traffic") {
    const maxBar = Math.max(1, ...context.bars);
    return (
      <div className="lens-brief-ctxbar" data-kind="traffic">
        <span className="lens-brief-k">{context.label}</span>
        <div className="lens-brief-traffic-spark" aria-hidden="true">
          {context.bars.map((value, index) => (
            <i
              key={`${index}-${value}`}
              data-hot={index >= context.bars.length - 2 ? "true" : "false"}
              style={{
                height: `${Math.max(
                  12,
                  Math.round((Math.max(0, value) / maxBar) * 100),
                )}%`,
              }}
            />
          ))}
        </div>
        <span className="lens-brief-nums">{context.countLabel}</span>
        {context.unreadLabel ? (
          <span className="lens-brief-unread-pill">{context.unreadLabel}</span>
        ) : null}
        {context.markRead ? (
          <Button
            variant="outline"
            size="xs"
            className="lens-brief-ctxbar-btn"
            onClick={() => void context.markRead?.()}
          >
            Mark read
          </Button>
        ) : null}
      </div>
    );
  }
  const reported = context.used != null && context.max != null && context.max > 0;
  const hasRemainingPercent = context.remainingPercent != null && Number.isFinite(context.remainingPercent);
  // A lane can report live usage without knowing the model's window (egregore
  // meta records last_total_tokens but no context_window yet) — show the real
  // number rather than dropping to "not reported".
  const usedOnly = !reported && context.used != null;
  const pct = reported
    ? Math.min(100, (context.used! / context.max!) * 100)
    : 0;
  const warn = !actionsOnly && (
    (reported && pct >= 80) ||
    (hasRemainingPercent && context.remainingPercent! <= 20)
  );
  const meterValue = reported ? context.used : hasRemainingPercent ? context.remainingPercent : context.used;
  const meterMax = reported ? context.max : hasRemainingPercent ? 100 : context.max;
  const compact = async () => {
    if (!context.compact || effectiveCompactState === "uncertain" || effectiveCompactState === "busy") return;
    setCompactState("busy");
    try {
      await context.compact();
      setCompactState("done");
    } catch (error) {
      // Unconfirmed compaction must stay fenced; only affirmative non-write errors return to idle.
      if (error instanceof Error && error.name === "CompactUncertainError") {
        setCompactState("uncertain");
      } else {
        setCompactState("idle");
      }
    }
  };

  if (actionsOnly && !context.compact) return null;

  return (
    <div
      className="lens-brief-ctxbar"
      data-warn={warn ? "true" : "false"}
    >
      {actionsOnly ? <span className="lens-brief-k">Context tools</span> : <>
      <span className="lens-brief-k">Context</span>
      <Meter value={meterValue} max={meterMax} />
      <span className="lens-brief-nums">
        {reported ? (
          <b>
            {formatTokens(context.used!)}/{formatTokens(context.max!)} ·{" "}
            {hasRemainingPercent
              ? `${Math.round(context.remainingPercent!)}% remaining`
              : `${Math.round(pct)}%`}
          </b>
        ) : hasRemainingPercent ? (
          <b>
            {Math.round(context.remainingPercent!)}% remaining
            {context.provenance ? ` · ${context.provenance}` : ""}
          </b>
        ) : usedOnly ? (
          <b>{formatTokens(context.used!)}</b>
        ) : (
          "not reported"
        )}
      </span>
      </>}
      {!actionsOnly && context.total != null ? (
        <>
          <span className="lens-brief-k">Total</span>
          <span className="lens-brief-nums">{formatTokens(context.total)}</span>
        </>
      ) : null}
      {context.compact ? (
        <Button
          variant="outline"
          size="xs"
          className="lens-brief-ctxbar-btn"
          data-compact-state={effectiveCompactState}
          title={
            effectiveCompactState === "uncertain"
              ? compactTitleProp ?? "Compaction status unconfirmed; wait before trying again."
              : undefined
          }
          disabled={effectiveCompactState === "busy" || effectiveCompactState === "uncertain"}
          onClick={() => void compact()}
        >
          {effectiveCompactState === "busy"
            ? "Compacting"
            : effectiveCompactState === "uncertain"
              ? "Compact unconfirmed"
              : effectiveCompactState === "done"
                ? "Compact sent"
                : "Compact"}
        </Button>
      ) : null}
    </div>
  );
}

// --- Drill down (wire .current tray + search + turn groups) -----------------

function DrilldownTab({
  drilldown,
  hideLiveHeader = false,
}: {
  drilldown: SessionBriefContract["drilldown"];
  hideLiveHeader?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [history, setHistory] = useState(drilldown.history.initial);
  const [results, setResults] = useState<readonly SessionBriefArtifact[] | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    // The contract can redraw from a cached head projection to a complete
    // PACT projection without remounting this tab. Mirror that new canonical
    // baseline immediately; otherwise the first (often empty) history remains
    // trapped in local state even though the backend returned Earlier rows.
    setHistory(drilldown.history.initial);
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
    <div className="lens-brief-panel">
      {drilldown.harnessLink ? (
        <button
          type="button"
          className="lens-brief-harness-row"
          onClick={drilldown.harnessLink.open}
        >
          <span className="lens-brief-k">Harness</span>
          <code>{drilldown.harnessLink.label}</code>
          <span className="lens-brief-harness-arrow" aria-hidden="true">
            ↗
          </span>
        </button>
      ) : null}

      {!hideLiveHeader || drilldown.latest.length > 0 ? (
        <div className="lens-brief-current">
          <div className="lens-brief-current-head">
            <span
              className="lens-brief-livedot"
              data-live={drilldown.live ? "true" : "false"}
              aria-hidden="true"
            />
            <span className="lens-brief-micro">Latest</span>
            <span className="lens-brief-current-scope">current turn</span>
            {drilldown.latestAt != null ? (
              <span className="lens-brief-when">{ago(drilldown.latestAt)}</span>
            ) : null}
          </div>
          {!hideLiveHeader && drilldown.live ? (
            <div className="lens-brief-current-live">
              {drilldown.live.label}
            </div>
          ) : null}
          <ArtifactCards
            artifacts={drilldown.latest}
            empty={drilldown.latestEmpty ?? "No fresh artifacts."}
            inTray
          />
        </div>
      ) : null}

      <div className="lens-brief-search">
        <span aria-hidden="true">⌕</span>
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={
            totalArtifacts > 0
              ? `Filter artifacts… (${totalArtifacts})`
              : "Filter artifacts…"
          }
        />
      </div>

      <div className="lens-brief-artifact-scroll" data-testid="artifact-history-scroll">
        {results ? (
          <>
            <SectionHeader className="lens-brief-artgroup-label">
              Results · {results.length}
            </SectionHeader>
            <ArtifactCards artifacts={results} empty="No matching artifacts." />
          </>
        ) : (
          <>
            {history.map((group) => (
              <ArtifactGroup key={group.id} group={group} />
            ))}
            {history.length === 0 ? (
              <EmptyState
                className="lens-brief-empty"
                body={drilldown.earlierEmpty ?? "No earlier artifacts."}
              />
            ) : null}
            {moreCount > 0 ? (
              <div className="lens-brief-more">
                + {moreCount} more, scroll or search
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function ArtifactGroup({ group }: { group: SessionBriefArtifactGroup }) {
  return (
    <>
      <SectionHeader className="lens-brief-artgroup-label">
        <span>{group.label}</span>
        <span className="lens-brief-artgroup-count">{group.artifacts.length}</span>
      </SectionHeader>
      <ArtifactCards artifacts={group.artifacts} empty="No artifacts." />
    </>
  );
}

function ArtifactCards({
  artifacts,
  empty,
  inTray = false,
}: {
  artifacts: readonly SessionBriefArtifact[];
  empty: string;
  inTray?: boolean;
}) {
  if (artifacts.length === 0) {
    return <EmptyState className="lens-brief-empty" body={empty} />;
  }
  return (
    <div className="lens-brief-cards">
      {artifacts.map((artifact, index) => {
        const run = artifact.actions[artifact.actions.primary];
        return (
          <div key={artifact.id} className="lens-brief-card">
            <div className="lens-brief-card-glyph">
              {artifact.kind.toUpperCase()}
            </div>
            <div className="lens-brief-card-stack">
              <span className="lens-brief-card-name">{artifact.name}</span>
              <span className="lens-brief-card-sub">
                {artifact.sub ?? "artifact"}
                {artifact.turn != null ? ` · turn ${artifact.turn}` : ""}
              </span>
            </div>
            {artifact.recency ? (
              <span
                className="lens-brief-card-recency"
                data-recency={artifact.recency}
              >
                {artifact.recency}
              </span>
            ) : null}
            {artifact.createdAt != null ? (
              <time
                className="lens-brief-card-time"
                dateTime={new Date(artifact.createdAt).toISOString()}
                title={new Date(artifact.createdAt).toLocaleString()}
              >
                {ago(artifact.createdAt)}
              </time>
            ) : null}
            {artifact.actions.reveal ? (
              <Button variant="outline" size="xs" onClick={artifact.actions.reveal}>
                Reveal
              </Button>
            ) : null}
            <Button
              variant={inTray && index === 0 ? "primary" : "outline"}
              size="xs"
              disabled={!run}
              onClick={run}
            >
              {capitalize(artifact.actions.primary)}
            </Button>
          </div>
        );
      })}
    </div>
  );
}

// --- Tasks (wire folds with live/done krows) --------------------------------

function TasksTab({ tasks }: { tasks: SessionBriefContract["tasks"] }) {
  return (
    <div className="lens-brief-panel">
      <div className="lens-brief-folds">
        <TaskFold label="Subagents" rows={tasks.subagents} />
        <TaskFold label="Background tasks" rows={tasks.background} />
      </div>
    </div>
  );
}

function MembersTab({
  members,
}: {
  members: NonNullable<SessionBriefContract["members"]>;
}) {
  return (
    <div className="lens-brief-panel">
      <div className="lens-brief-roster">
        {members.rows.length === 0 ? (
          <EmptyState className="lens-brief-empty" body="No members reported." />
        ) : (
          members.rows.map((member) => (
            <MemberRow key={member.id} member={member} />
          ))
        )}
        {members.add ? (
          <div className="lens-brief-addrow">
            <ActionButton action={members.add} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function MemberRow({ member }: { member: SessionBriefMemberRow }) {
  return (
    <div
      className="lens-brief-member"
      data-presence={member.presence ?? "unknown"}
    >
      <SessionBriefAvatar avatar={{ kind: "identicon", seed: member.avatarSeed }} />
      <div className="lens-brief-member-main">
        <div className="lens-brief-member-top">
          <b>{member.name}</b>
          {member.handle ? <code>{member.handle}</code> : null}
          {member.role ? <span>{member.role}</span> : null}
        </div>
        {member.detail ? (
          <div className="lens-brief-member-detail">{member.detail}</div>
        ) : null}
      </div>
      {member.openBrief ? (
        <Button variant="outline" size="xs" onClick={member.openBrief}>
          Brief
        </Button>
      ) : null}
    </div>
  );
}

function TaskFold({
  label,
  rows,
}: {
  label: string;
  rows: readonly SessionBriefTaskRow[];
}) {
  const live = rows.filter((row) => row.live);
  const done = rows.length - live.length;
  const ordered = [...live, ...rows.filter((row) => !row.live)];
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (live.length === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live.length]);
  return (
    <Disclosure
      label={label}
      meta={
        rows.length === 0
          ? undefined
          : `${live.length} live${done > 0 ? ` · ${done} done` : ""}`
      }
    >
      {rows.length === 0 ? (
        <EmptyState className="lens-brief-empty" body="Nothing running." />
      ) : (
        ordered.map((row) => (
          <div
            key={row.id}
            className="lens-brief-krow"
            data-live={row.live ? "true" : "false"}
          >
            <span className="lens-brief-k">{row.live ? "live" : "done"}</span>
            <button
              type="button"
              className="lens-brief-krow-main"
              onClick={row.open}
            >
              <span data-warn={row.live ? "true" : "false"}>{row.label}</span>
              {row.detail ? <> — {row.detail}</> : null}
            </button>
            {row.model ? (
              <code className="lens-brief-krow-model">{row.model}</code>
            ) : null}
            <span className="lens-brief-sub">
              {row.turn != null ? `turn ${row.turn} · ` : ""}
              {row.live
                ? formatSubagentElapsed(row.startedAt, nowMs)
                : duration(row.durationMs)}
            </span>
            {row.live && row.stop ? (
              <Button variant="outline" size="xs" onClick={() => void row.stop!()}>
                Stop
              </Button>
            ) : !row.live && row.restart ? (
              <Button
                variant="outline"
                size="xs"
                onClick={() => void row.restart!()}
              >
                Restart
              </Button>
            ) : null}
          </div>
        ))
      )}
    </Disclosure>
  );
}

// --- Session (wire capability folds) -----------------------------------------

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
          : section.kind === "facts"
            ? section.rows.length > 0
            : section.ops.length > 0 || section.granted.length > 0,
  );
  if (visible.length === 0) {
    return (
      <div className="lens-brief-panel">
        <EmptyState className="lens-brief-empty" body="No session capabilities." />
      </div>
    );
  }
  return (
    <div className="lens-brief-panel">
      <div className="lens-brief-folds">
        {visible.map((section) => (
          <SessionSectionView
            key={sectionId(section)}
            section={section}
            onOpenScaffold={onOpenScaffold}
          />
        ))}
      </div>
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
      <Disclosure label={section.label} meta={section.items.length}>
        {section.items.length === 0 ? (
          <EmptyState className="lens-brief-empty" body="No tools reported." />
        ) : (
          <div className="lens-brief-chipwrap">
            {section.items.map((item) => (
              <Chip key={item.name} data-on={item.on ? "true" : "false"}>
                {item.name}
              </Chip>
            ))}
          </div>
        )}
      </Disclosure>
    );
  }
  if (section.kind === "skills") {
    return (
      <Disclosure label={section.label ?? "Skills"} meta={section.items.length}>
        <div className="lens-brief-skilllist">
          {section.items.map((item) => (
            <DropdownMenu key={item.path}>
              <DropdownMenuTrigger asChild>
                <button type="button" className="lens-brief-skillrow">
                  <span
                    className="lens-brief-skill-st"
                    data-active={item.active ? "true" : "false"}
                    aria-hidden="true"
                  />
                  <span className="lens-brief-skill-nm">{item.name}</span>
                  <code className="lens-brief-skill-pth">{item.path}</code>
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem onSelect={item.goTo}>Go to</DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => void item.setActive(!item.active)}
                >
                  {item.active ? "Deactivate" : "Activate"}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ))}
        </div>
        <div className="lens-brief-fold-note">
          click a skill → Go to (read it) · Activate / Deactivate
        </div>
      </Disclosure>
    );
  }
  if (section.kind === "scaffolds") {
    return (
      <Disclosure label={section.label ?? "Scaffolds"} meta={section.items.length}>
        <div className="lens-brief-chipwrap">
          {section.items.map((item) => (
            <Chip
              key={item.key}
              asChild
              data-on={item.on === false ? "false" : "true"}
            >
              <button
                type="button"
                data-scaffold={item.key}
                onClick={() => onOpenScaffold(item)}
              >
                {item.key}
              </button>
            </Chip>
          ))}
        </div>
        <div className="lens-brief-fold-note">
          click a scaffold → drill-in page (running config · tools +
          descriptions · live state · context size)
        </div>
      </Disclosure>
    );
  }
  if (section.kind === "facts") {
    return (
      <Disclosure
        label={section.label}
        meta={section.meta}
        defaultOpen={section.defaultOpen ?? true}
      >
        <KrowRows rows={section.rows} />
      </Disclosure>
    );
  }
  return (
    <Disclosure
      label={section.label ?? "System control"}
      meta={section.ops.length ? `${section.ops.length} ops` : undefined}
    >
      <div className="lens-brief-chipwrap">
        {section.ops.map((item) => (
          <Chip key={item} data-on="true">
            {item}
          </Chip>
        ))}
      </div>
      {section.granted.length > 0 ? (
        <div className="lens-brief-krow">
          <span className="lens-brief-k">granted</span>
          {section.granted.join(" · ")}
        </div>
      ) : null}
      {section.activeRequest ? (
        <div className="lens-brief-krow">
          <span className="lens-brief-k">active request</span>
          <span data-warn="true">{section.activeRequest.label}</span>
          <span className="lens-brief-sub">{section.activeRequest.detail}</span>
        </div>
      ) : null}
    </Disclosure>
  );
}

// --- Scaffold drill-in (wire design C) ---------------------------------------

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
      className="lens-brief-scaffold-page"
      data-testid="session-brief-scaffold"
    >
      <div className="lens-brief-tbar">
        <Button variant="outline" size="sm" onClick={onBack}>
          ← Session
        </Button>
        <span className="lens-brief-tbar-sub">scaffold · {scaffold.key}</span>
      </div>
      <div className="lens-brief-body">
        <div className="lens-brief-profile">
          <div className="lens-brief-profile-head">
            <b>{scaffold.key}</b>
            <span className="lens-brief-tag">{scaffold.tag}</span>
          </div>
          <div className="lens-brief-profile-body">
            {scaffold.about ? (
              <div className="lens-brief-krow">
                <span className="lens-brief-k">About</span>
                {scaffold.about.text}
                {scaffold.about.source ? (
                  <span className="lens-brief-sub">{scaffold.about.source}</span>
                ) : null}
                {scaffold.about.view ? (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => void scaffold.about!.view!()}
                  >
                    View
                  </Button>
                ) : null}
              </div>
            ) : null}
            <KrowRows rows={scaffold.config} />
          </div>
        </div>
        {ctx ? (
          <div
            className="lens-brief-profile"
            data-tone={pct >= 80 ? "warn" : "normal"}
          >
            <div className="lens-brief-profile-head">
              <b>Context</b>
              <span className="lens-brief-tag">
                {ctx.note ?? "token_usage() · live"}
              </span>
            </div>
            <div className="lens-brief-profile-body">
              <div className="lens-brief-ctxbar lens-brief-ctxbar-bare">
                <Meter value={ctx.used} max={ctx.limit} />
                <span className="lens-brief-nums">
                  {formatTokens(ctx.used)} / {formatTokens(ctx.limit)} ·{" "}
                  {Math.round(pct)}%
                </span>
              </div>
              <div className="lens-brief-krow">
                <span className="lens-brief-k">Limit</span>
                <code>{formatTokens(ctx.limit)}</code>
                <span className="lens-brief-sub">
                  token_limit (absolute) · warns at 80%
                </span>
              </div>
            </div>
          </div>
        ) : null}
        <div className="lens-brief-profile">
          <div className="lens-brief-profile-head">
            <b>Tools</b>
            <span className="lens-brief-tag">{scaffold.tools.length}</span>
          </div>
          <div className="lens-brief-profile-body">
            {scaffold.tools.length === 0 ? (
              <EmptyState className="lens-brief-empty" body="No tools reported." />
            ) : (
              scaffold.tools.map((tool) => (
                <div key={tool.name} className="lens-brief-krow">
                  <span className="lens-brief-k">{tool.name}</span>
                  {tool.description}
                  <span className="lens-brief-sub">
                    {[tool.uses != null ? `${tool.uses}×` : null, tool.source]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {tool.view ? (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => void tool.view!()}
                    >
                      View
                    </Button>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </div>
        {scaffold.liveState && scaffold.liveState.length > 0 ? (
          <div className="lens-brief-profile">
            <div className="lens-brief-profile-head">
              <b>Live state</b>
              <span className="lens-brief-tag">current</span>
            </div>
            <div className="lens-brief-profile-body">
              <KrowRows rows={scaffold.liveState} />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// --- Details (wire .profile cards) -------------------------------------------

function DetailsTab({ cards }: { cards: readonly SessionBriefDetailCard[] }) {
  return (
    <div className="lens-brief-panel">
      {cards.length === 0 ? (
        <EmptyState className="lens-brief-empty" body="No runtime details." />
      ) : (
        cards.map((card) => <DetailCardView key={card.id} card={card} />)
      )}
    </div>
  );
}

function DetailCardView({ card }: { card: SessionBriefDetailCard }) {
  return (
    <div className="lens-brief-profile" data-tone={card.tone ?? "normal"}>
      <div className="lens-brief-profile-head">
        <b>{card.title}</b>
        {card.tag ? <span className="lens-brief-tag">{card.tag}</span> : null}
      </div>
      <div className="lens-brief-profile-body">
        <KrowRows rows={card.rows} />
      </div>
      {card.storage?.map((row) => (
        <DetailStorageRow key={row.label} row={row} />
      ))}
      {!card.storage?.length && card.actions?.length ? (
        <div className="lens-brief-storage">
          {card.actions.map((action) => (
            <ActionButton key={action.label} action={action} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function DetailStorageRow({ row }: { row: SessionBriefStorageRow }) {
  return (
    <div className="lens-brief-storage">
      <span className="lens-brief-k">{row.label}</span>
      <Value value={row.value} mono={row.mono} />
      {row.actions?.length ? (
        <span className="lens-brief-storage-actions">
          {row.actions.map((action) => (
            <ActionButton key={action.label} action={action} />
          ))}
        </span>
      ) : null}
    </div>
  );
}

function KrowRows({ rows }: { rows: readonly SessionBriefDetailRow[] }) {
  return (
    <>
      {rows.map((row) => (
        <div key={row.label} className="lens-brief-krow">
          <span className="lens-brief-k">{row.label}</span>
          {row.node ? (
            <span className="lens-brief-krow-node">{row.node}</span>
          ) : (
            <Value value={row.value} mono={row.mono} />
          )}
          {row.action ? <ActionButton action={row.action} /> : null}
        </div>
      ))}
    </>
  );
}

function ActionButton({ action }: { action: SessionBriefAction }) {
  return (
    <Button
      variant={action.tone === "danger" ? "destructive" : "outline"}
      size="xs"
      data-tone={action.tone ?? "normal"}
      className="lens-brief-row-action"
      onClick={(event) => {
        event.stopPropagation();
        void action.run();
      }}
    >
      {action.label}
    </Button>
  );
}

function SessionBriefAvatar({
  avatar,
}: {
  avatar: SessionBriefContract["hero"]["avatar"];
}) {
  if (avatar.kind === "custom") {
    return (
      <span
        className="lens-brief-avatar"
        data-kind="custom"
        data-avatar-key={avatar.key}
      >
        {avatar.node}
      </span>
    );
  }
  if (avatar.kind === "profile-glyph") {
    return (
      <span className="lens-brief-avatar" data-kind="profile-glyph">
        {initials(avatar.seed)}
      </span>
    );
  }
  const marks = identiconMarks(avatar.seed);
  return (
    <span
      className="lens-brief-avatar"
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
  if (section.kind === "facts") return section.id;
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

function ago(timestamp: number): string {
  return `${elapsed(timestamp)} ago`;
}

function elapsed(startedAt: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.round(days / 365)}y`;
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
