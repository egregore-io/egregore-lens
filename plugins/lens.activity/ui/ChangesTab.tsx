import { PageComing } from "@/ui/design/patterns/layout";
import { PageMotion } from "@/ui/design/motion/PageMotion";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  GitBranch,
  RefreshCw,
  X,
} from "lucide-react";
import { TicketChip } from "@/ui/extensions/host";
import {
  useProjectChanges,
  type ChangesStore,
  type ChangeSummary,
  type ChangeTicket,
  type GateDef,
} from "./changesStore";
import {
  formatChangeTime,
  HistoryFlowSvg,
  MakerFace,
  MakerFaces,
  ProofSummary,
  ticketTone,
} from "./changesParts";
import { ChangeDetailView } from "./ChangeDetailView";
import { BranchesTile, StageRings } from "./StageRings";

type ScopeView = "gates" | "all";

function rowSubtitle(change: ChangeSummary): { text: string; stopped: boolean } {
  if (change.notNeeded) {
    return {
      text: change.notNeeded.reason ? `Not needed · ${change.notNeeded.reason}` : "Not needed any more",
      stopped: false,
    };
  }
  if (change.mergedAnotherWay) {
    return {
      text: change.mergedAnotherWay.viaShortOid
        ? `Came in another way (${change.mergedAnotherWay.viaShortOid})`
        : "Came in another way",
      stopped: false,
    };
  }
  if (change.gate?.stopped) {
    return { text: change.gate.reason || "Stopped", stopped: true };
  }
  if (change.gate?.reason) {
    return { text: change.gate.reason, stopped: false };
  }
  if (change.gate?.gateId === "done" && change.endedAt) {
    return { text: `since ${formatChangeTime(change.endedAt)}`, stopped: false };
  }
  if (change.historical) {
    return { text: change.merged ? "Earlier merge" : "Earlier branch", stopped: false };
  }
  if (!change.merged && change.branch) {
    return {
      text: change.mergeCheckStatus === "pending"
        ? `Branch ${change.branch} · checking if merged`
        : `Branch ${change.branch}`,
      stopped: false,
    };
  }
  return { text: change.explained ? "" : "Not explained yet", stopped: false };
}

function historySubtitle(change: ChangeSummary): string {
  const parts: string[] = [];
  if (change.repoLabel) parts.push(change.repoLabel);
  if (change.tag === "critical") parts.push("critical");
  if (change.notNeeded) {
    parts.push(change.notNeeded.reason ? `not needed · ${change.notNeeded.reason}` : "not needed any more");
  } else if (change.mergedAnotherWay) {
    parts.push(
      change.mergedAnotherWay.viaShortOid
        ? `came in another way (${change.mergedAnotherWay.viaShortOid})`
        : "came in another way",
    );
  } else if (change.gate?.stopped) {
    parts.push(change.gate.reason || `Stopped by ${change.gate.stoppedBy ?? "reviewer"}`);
  } else if (change.gate?.gateName && !change.historical) {
    parts.push(change.gate.reason || change.gate.gateName);
  } else if (change.inProgress && change.branch) {
    parts.push(
      change.mergeCheckStatus === "pending"
        ? `in progress · ${change.branch} · checking if merged`
        : `in progress · ${change.branch}`,
    );
  } else if (!change.merged && change.branch) {
    parts.push(
      change.mergeCheckStatus === "pending"
        ? `branch ${change.branch} · checking if merged`
        : `branch ${change.branch}`,
    );
  } else if (!change.explained) {
    parts.push("not explained yet");
  }
  return parts.join(", ");
}

function ChangeRow({
  change,
  makerSeeds,
  lit = false,
  onHover,
  onOpen,
}: {
  change: ChangeSummary;
  makerSeeds: ReadonlyMap<string, string>;
  lit?: boolean;
  onHover?: (changeKey: string) => void;
  onOpen: (change: ChangeSummary) => void;
}) {
  const { text, stopped } = rowSubtitle(change);
  const turn = change.gate?.turn ?? "";
  const turnSeed =
    change.gate?.turnAvatarSeed ??
    change.agents.find((agent) => agent.name === turn)?.avatarSeed ??
    makerSeeds.get(turn);
  const [maker = "?", ...others] = change.makers;
  const firstTicket = change.tickets[0] ?? null;
  const extraTickets = Math.max(0, change.tickets.length - 1);

  return (
    <div className="changes-row" data-lit={lit || undefined} onMouseEnter={onHover && (() => onHover(change.changeKey))}>
      <MakerFace name={maker} seed={change.agents.find((agent) => agent.name === maker)?.avatarSeed ?? makerSeeds.get(maker)} />
      <div className="changes-row-body">
        <button type="button" className="changes-row-main" onClick={() => onOpen(change)}>
          <b>{change.title}</b>
        </button>
        <small>
          {others.length > 0 ? <MakerFaces makers={others} agents={change.agents} max={3} small /> : null}
          {firstTicket ? (
            <>
              <TicketChip alias={firstTicket.ref} />
              {extraTickets > 0 ? <i className="changes-more-tickets">+{extraTickets}</i> : null}
            </>
          ) : null}
          {stopped ? <em>{text}</em> : text ? <span>{text}</span> : null}
        </small>
      </div>
      {turn === "You" ? (
        <span className="changes-turn changes-turn-wait">
          {change.gate?.waitingForAnswer || (change.needsYou && change.needsYou.length > 0)
            ? "Waits for your answer"
            : "You review it"}
        </span>
      ) : turn ? (
        <span className="changes-turn changes-turn-agent" title={`${turn}'s turn`}>
          <MakerFace name={turn} seed={turnSeed} small />
        </span>
      ) : (
        <span />
      )}
      <ChevronRight className="changes-ico changes-chevron" aria-hidden="true" />
    </div>
  );
}

export function ChangesTab({
  store,
  projectId,
  onOpenChange,
}: {
  store: ChangesStore;
  projectId: string;
  onOpenChange?: (change: ChangeSummary) => void;
}) {
  const { snapshot, refresh, loadMoreMerges, loadMoreBranches, loadOlderBranches } =
    useProjectChanges(store, projectId);
  const [scope, setScope] = useState<ScopeView>("gates");
  const [makerFilter, setMakerFilter] = useState<string | null>(null);
  const [ticketFilter, setTicketFilter] = useState<string | null>(null);
  const [ticketMenuOpen, setTicketMenuOpen] = useState(false);
  const [chosenStage, setChosenStage] = useState<string | null>(null);
  const [showInProgress, setShowInProgress] = useState(false);
  const [showOlder, setShowOlder] = useState(false);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<ChangeSummary | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const focusReturnRef = useRef(false);
  const [narrowRail, setNarrowRail] = useState(false);

  const navigateScope = (next: ScopeView) => {
    focusReturnRef.current = true;
    setScope(next);
  };

  const navigateSelected = (next: ChangeSummary | null) => {
    focusReturnRef.current = true;
    setSelected(next);
  };

  const openChange = (change: ChangeSummary) => {
    if (onOpenChange) onOpenChange(change);
    else navigateSelected(change);
  };

  useEffect(() => {
    if (!focusReturnRef.current) return;
    focusReturnRef.current = false;
    const root = rootRef.current;
    if (!root) return;
    const active = document.activeElement;
    if (!active || active === document.body || !root.contains(active)) {
      root.focus({ preventScroll: true });
    }
  }, [selected, scope]);

  // Reset view state on project switch.
  useEffect(() => {
    setScope("gates");
    setMakerFilter(null);
    setTicketFilter(null);
    setTicketMenuOpen(false);
    setChosenStage(null);
    setShowInProgress(false);
    setShowOlder(false);
    setSelected(null);
  }, [projectId]);

  useEffect(() => {
    const node = rootRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const update = () => setNarrowRail(node.getBoundingClientRect().width < 640);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    if (ticketMenuOpen) {
      event.stopPropagation();
      setTicketMenuOpen(false);
    } else if (selected) {
      event.stopPropagation();
      navigateSelected(null);
    } else if (scope !== "gates") {
      event.stopPropagation();
      navigateScope("gates");
    }
  };

  // Active items shown across gates: non-historical merges + ready unmerged branches.
  const activeItems = useMemo(() => {
    const gatedMerges = snapshot.merges.filter((item) => !item.historical && item.gate !== null);
    const gatedBranches = snapshot.branches.filter(
      (item) => !item.historical && !item.inProgress && item.gate !== null,
    );
    return [...gatedBranches, ...gatedMerges];
  }, [snapshot.merges, snapshot.branches]);

  // Branches actively being worked on, not yet handed over for review.
  const inProgressItems = useMemo(
    () => snapshot.branches.filter((item) => !item.historical && Boolean(item.inProgress)),
    [snapshot.branches],
  );

  const visibleInProgress = useMemo(
    () =>
      makerFilter
        ? inProgressItems.filter((item) => item.makers.includes(makerFilter))
        : inProgressItems,
    [inProgressItems, makerFilter],
  );

  // History list: all loaded merges + active branches sorted newest first.
  const historyItems = useMemo(() => {
    const combined = [...snapshot.branches, ...snapshot.merges];
    combined.sort((a, b) => {
      const aWhen = a.endedAt ?? a.startedAt;
      const bWhen = b.endedAt ?? b.startedAt;
      return bWhen - aWhen || a.changeKey.localeCompare(b.changeKey);
    });
    return combined;
  }, [snapshot.branches, snapshot.merges]);

  // Stable avatar seeds by display name so faces match the rail and chat tabs everywhere.
  const makerSeeds = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of [...snapshot.branches, ...snapshot.merges, ...(snapshot.olderBranches ?? [])]) {
      for (const agent of item.agents) {
        if (agent.name && agent.avatarSeed && !map.has(agent.name)) {
          map.set(agent.name, agent.avatarSeed);
        }
      }
      if (item.gate?.turn && item.gate.turnAvatarSeed && !map.has(item.gate.turn)) {
        map.set(item.gate.turn, item.gate.turnAvatarSeed);
      }
    }
    return map;
  }, [snapshot.branches, snapshot.merges, snapshot.olderBranches]);

  const onTheirWay = useMemo(
    () => activeItems.filter((item) => item.gate?.gateId !== "done"),
    [activeItems],
  );

  const waitingOnYou = useMemo(
    () => activeItems.filter((item) => item.gate?.gateId === "review" && item.gate.turn === "You"),
    [activeItems],
  );

  // Known makers with counts (unknown "?" never listed as a filter button, matching drawing).
  const makersForScope = useMemo(() => {
    const source = scope === "gates" ? [...activeItems, ...inProgressItems] : historyItems;
    const counts = new Map<string, number>();
    for (const item of source) {
      for (const maker of item.makers) {
        if (!maker || maker === "?") continue;
        counts.set(maker, (counts.get(maker) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [scope, activeItems, inProgressItems, historyItems]);

  const ticketsForHistory = useMemo(() => {
    const map = new Map<string, { ticket: ChangeTicket; count: number }>();
    for (const item of historyItems) {
      for (const ticket of item.tickets) {
        const current = map.get(ticket.ref);
        if (current) current.count += 1;
        else map.set(ticket.ref, { ticket, count: 1 });
      }
    }
    return [...map.values()].sort((a, b) => b.count - a.count || a.ticket.ref.localeCompare(b.ticket.ref));
  }, [historyItems]);

  const byGate = useMemo(() => {
    const map = new Map<string, ChangeSummary[]>();
    for (const gate of snapshot.gates) map.set(gate.id, []);
    for (const item of activeItems) {
      if (makerFilter && !item.makers.includes(makerFilter)) continue;
      const gateId = item.gate?.gateId;
      if (!gateId) continue;
      const bucket = map.get(gateId);
      if (bucket) bucket.push(item);
    }
    return map;
  }, [snapshot.gates, activeItems, makerFilter]);

  const toggleOlderBranches = () => {
    const next = !showOlder;
    setShowOlder(next);
    if (next && snapshot.olderBranches === null) {
      void loadOlderBranches(false);
    }
  };

  if (snapshot.status === "loading") {
    return (
      <div className="changes-tab" ref={rootRef} tabIndex={-1} onKeyDown={handleTabKeyDown}>
        <PageComing label="Reading changes…" />
      </div>
    );
  }

  if (snapshot.status === "error" && !snapshot.repos.length) {
    return (
      <div className="changes-tab" ref={rootRef} tabIndex={-1} onKeyDown={handleTabKeyDown}>
        <div className="changes-empty" role="alert">
          <p>{snapshot.error || "Could not read project changes."}</p>
          <button type="button" className="changes-btn" onClick={refresh}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (!snapshot.repos.length) {
    return (
      <div className="changes-tab" ref={rootRef} tabIndex={-1} onKeyDown={handleTabKeyDown}>
        <div className="changes-empty" role="status">
          <h2>No linked repository yet</h2>
          <p className="changes-sm">Link a git folder to this project in Overview or Settings to see its changes here.</p>
        </div>
      </div>
    );
  }

  if (selected) {
    return (
      <div className="changes-tab changes-tab-detail" ref={rootRef} tabIndex={-1} onKeyDown={handleTabKeyDown}>
        <ChangeDetailView
          key="change"
          store={store}
          projectId={projectId}
          repoId={selected.repoId}
          oid={selected.kind === "branch" && selected.branch ? null : selected.oid}
          branch={selected.kind === "branch" && selected.branch ? selected.branch : null}
          backLabel={scope === "all" ? "History" : "Changes"}
          onBack={() => navigateSelected(null)}
        />
        <PageMotion key="pages" page="change" depth={2} />
      </div>
    );
  }

  const olderRows = snapshot.loadingOlderBranches && !snapshot.olderBranches?.length ? (
  <p className="changes-sm" role="status">
    Loading older branches…
  </p>
) : (
  <>
    {(snapshot.olderBranches ?? []).map((item) => (
      <ChangeRow
        key={item.changeKey}
        change={item}
        makerSeeds={makerSeeds}
        onOpen={openChange}
      />
    ))}
    {snapshot.olderBranchesNextCursor ? (
      <button
        type="button"
        className="changes-link changes-link-all"
        disabled={snapshot.loadingOlderBranches}
        onClick={() => void loadOlderBranches(true)}
      >
        {snapshot.loadingOlderBranches ? "Loading…" : "Show more"}
      </button>
    ) : null}
  </>
);

  const makerChips = makersForScope.length > 0 ? (
    <div className="changes-who" role="group" aria-label="Made by">
      <button type="button" aria-pressed={makerFilter === null} onClick={() => setMakerFilter(null)}>
        Everyone
      </button>
      {makersForScope.map(([name, count]) => (
        <button
          key={name}
          type="button"
          aria-pressed={makerFilter === name}
          onClick={() => setMakerFilter((cur) => (cur === name ? null : name))}
        >
          <MakerFace name={name} seed={makerSeeds.get(name)} />
          <span>{name}</span>
          <small>{count}</small>
        </button>
      ))}
    </div>
  ) : null;

  if (scope === "all") {
    const activeTicket = ticketFilter
      ? ticketsForHistory.find((entry) => entry.ticket.ref === ticketFilter)?.ticket ?? null
      : null;
    const hasFilter = Boolean(makerFilter || ticketFilter);
    const matchFilter = hasFilter
      ? (item: ChangeSummary) =>
          (!makerFilter || item.makers.includes(makerFilter)) &&
          (!ticketFilter || item.tickets.some((t) => t.ref === ticketFilter))
      : null;
    const rowHeight = 58;
    const railWidth = narrowRail ? 46 : 74;
    const historyHeading =
      historyItems.length === 0
        ? "No changes recorded yet"
        : snapshot.totalMerges !== null
          ? `${snapshot.totalMerges} ${snapshot.totalMerges === 1 ? "merge" : "merges"}${
              snapshot.totalBranches > 0
                ? `, ${snapshot.totalBranches} ${snapshot.totalBranches === 1 ? "open branch" : "open branches"}`
                : ""
            }`
          : snapshot.totalBranches > 0
            ? `Change history, ${snapshot.totalBranches} ${snapshot.totalBranches === 1 ? "open branch" : "open branches"}`
            : "Change history";

    return (
      <div className="changes-tab changes-history-wrap" ref={rootRef} tabIndex={-1} onKeyDown={handleTabKeyDown}>
        <PageMotion key="pages" page="history" depth={1} />
        <div key="history" className="changes-history">
          <div className="changes-crumb-bar">
            <button
              type="button"
              className="changes-crumb"
              onClick={() => {
                navigateScope("gates");
                setTicketMenuOpen(false);
              }}
            >
              <ArrowLeft className="changes-ico" aria-hidden="true" />
              <span>Changes</span>
            </button>
            <ChevronRight className="changes-ico changes-crumb-sep" aria-hidden="true" />
            <span className="changes-crumb-here">History</span>
            {!snapshot.live ? (
              <button
                type="button"
                className="changes-btn changes-refresh-btn"
                onClick={refresh}
                disabled={snapshot.refreshing}
              >
                <RefreshCw className="changes-ico" aria-hidden="true" />
                <span>{snapshot.refreshing ? "Refreshing…" : "Refresh"}</span>
              </button>
            ) : null}
          </div>

          <h1>{historyHeading}</h1>

          {makerChips}

          {ticketsForHistory.length > 0 ? (
            <div className="changes-tkf">
              <button
                type="button"
                aria-expanded={ticketMenuOpen}
                onClick={() => setTicketMenuOpen((open) => !open)}
              >
                {activeTicket ? (
                  <>
                    <i className="changes-status-dot" data-tone={ticketTone(activeTicket.status)} aria-hidden="true" />
                    <span>
                      {activeTicket.ref}
                      {activeTicket.title ? `, ${activeTicket.title}` : ""}
                    </span>
                  </>
                ) : (
                  <span>Every ticket</span>
                )}
                <ChevronDown className="changes-ico" aria-hidden="true" />
              </button>
              {ticketFilter ? (
                <button
                  type="button"
                  aria-label="Clear ticket filter"
                  onClick={() => {
                    setTicketFilter(null);
                    setTicketMenuOpen(false);
                  }}
                >
                  <X className="changes-ico" aria-hidden="true" />
                </button>
              ) : null}
              {ticketMenuOpen ? (
                <div className="changes-menu" role="menu">
                  {ticketsForHistory.map(({ ticket, count }) => (
                    <button
                      key={ticket.ref}
                      type="button"
                      className="changes-menu-item"
                      onClick={() => {
                        setTicketFilter(ticket.ref);
                        setTicketMenuOpen(false);
                      }}
                    >
                      <i className="changes-status-dot" data-tone={ticketTone(ticket.status)} aria-hidden="true" />
                      <small>{ticket.ref}</small>
                      <b>{ticket.title || ticket.ref}</b>
                      <em>{count}</em>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {historyItems.length > 0 ? (
            <div
              className="changes-flow"
              style={{ ["--changes-rail" as string]: `${railWidth}px` }}
              onMouseLeave={() => setHoveredKey(null)}
            >
              <HistoryFlowSvg
                items={historyItems}
                rowHeight={rowHeight}
                railWidth={railWidth}
                hoveredKey={hoveredKey}
                matchFilter={matchFilter}
              />
              {historyItems.map((item) => {
                const dimmed = matchFilter ? !matchFilter(item) : false;
                const firstTicket = item.tickets[0] ?? null;
                const extraTickets = Math.max(0, item.tickets.length - 1);
                const sub = historySubtitle(item);
                const when = formatChangeTime(item.endedAt ?? item.startedAt);
                return (
                  <div
                    key={item.changeKey}
                    className={`changes-flow-row${dimmed ? " is-off" : ""}`}
                    onMouseEnter={() => setHoveredKey(item.changeKey)}
                  >
                    <MakerFaces makers={item.makers} agents={item.agents} max={narrowRail ? 3 : 6} />
                    <div className="changes-flow-body">
                      <button
                        type="button"
                        className="changes-row-main"
                        onClick={() => openChange(item)}
                      >
                        <b>{item.title}</b>
                      </button>
                      <small>
                        {firstTicket ? (
                          <>
                            <TicketChip alias={firstTicket.ref} />
                            {extraTickets > 0 ? <i className="changes-more-tickets">+{extraTickets}</i> : null}
                          </>
                        ) : null}
                        {item.gate?.stopped ? <em>{sub}</em> : <span>{sub}</span>}
                      </small>
                    </div>
                    <ProofSummary proofs={item.proofs} builds={item.builds} />
                    <span className="changes-end">{when}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="changes-sm">No merges or open branches found on this line.</p>
          )}

          <div className="changes-paging">
            {snapshot.mergesNextCursor ? (
              <button
                type="button"
                className="changes-btn"
                disabled={snapshot.loadingMoreMerges}
                onClick={() => void loadMoreMerges()}
              >
                {snapshot.loadingMoreMerges ? "Loading merges…" : "Show more merges"}
              </button>
            ) : null}
            {snapshot.branchesNextCursor ? (
              <button
                type="button"
                className="changes-btn"
                disabled={snapshot.loadingMoreBranches}
                onClick={() => void loadMoreBranches()}
              >
                {snapshot.loadingMoreBranches ? "Loading branches…" : "Show more branches"}
              </button>
            ) : null}
            {snapshot.olderBranchesCount > 0 ? (
              <button type="button" className="changes-btn" onClick={toggleOlderBranches}>
                {showOlder
                  ? "Hide older branches"
                  : `Older branches (${snapshot.olderBranchesCount})`}
              </button>
            ) : null}
          </div>

          {showOlder && snapshot.olderBranchesCount > 0 ? (
            <section className="changes-card changes-older-card">
              <header>
                <GitBranch className="changes-ico" aria-hidden="true" />
                <h2>Older branches</h2>
                <small>{snapshot.olderBranchesCount}</small>
                <span>Before Changes was switched on</span>
              </header>
              {olderRows}
            </section>
          ) : null}
        </div>
      </div>
    );
  }

  const countOf = (gate: GateDef) => byGate.get(gate.id)?.length ?? 0;
  // What waits for the person first, then the stage with the most in it. What is released waits for nothing.
  const openStage =
    snapshot.gates.find((gate) => gate.id === chosenStage) ??
    snapshot.gates.find((gate) => byGate.get(gate.id)?.some((item) => item.gate?.turn === "You")) ??
    snapshot.gates
      .filter((gate) => gate.kind !== "done")
      .reduce<GateDef | null>((most, gate) => (!most || countOf(gate) > countOf(most) ? gate : most), null) ??
    snapshot.gates[0];
  const openItems = openStage ? byGate.get(openStage.id) ?? [] : [];
  const inProgressCount = makerFilter ? visibleInProgress.length : snapshot.totalInProgress ?? visibleInProgress.length;
  const branchesWord = (count: number) => `${count} ${count === 1 ? "branch" : "branches"}`;

  return (
    <div className="changes-tab" ref={rootRef} tabIndex={-1} onKeyDown={handleTabKeyDown}>
      <PageMotion key="pages" page="gates" depth={0} />
      <div className="changes-stages">
        <div className="changes-head">
          <h1>
            {onTheirWay.length > 0
              ? `${onTheirWay.length} ${onTheirWay.length === 1 ? "change" : "changes"} on the way`
              : "No changes on the way"}
          </h1>
          {!snapshot.live ? (
            <button type="button" className="changes-btn" disabled={snapshot.refreshing} onClick={refresh}>
              <RefreshCw className="changes-ico" aria-hidden="true" />
              <span>{snapshot.refreshing ? "Refreshing…" : "Refresh"}</span>
            </button>
          ) : null}
          {waitingOnYou.length > 0 ? (
            <button type="button" className="changes-btn changes-btn-main" onClick={() => openChange(waitingOnYou[0]!)}>
              <span>Start</span>
              <ArrowRight className="changes-ico" aria-hidden="true" />
            </button>
          ) : null}
        </div>
        {makerChips}

        {openStage ? (
          <StageRings
            gates={snapshot.gates}
            byGate={byGate}
            open={openStage}
            onOpenStage={(gateId) => {
              setChosenStage(gateId);
              setHoveredKey(null);
            }}
            hoveredKey={hoveredKey}
            onHover={setHoveredKey}
            onOpenChange={openChange}
            seedOf={(name) => makerSeeds.get(name)}
          >
            <header>
              <h2>{openStage.name}</h2>
              <i>{openItems.length}</i>
              {openStage.hint ? <small>{openStage.hint}</small> : null}
            </header>
            <div className="changes-rings-rows">
              {openItems.map((item) => (
                <ChangeRow
                  key={item.changeKey}
                  change={item}
                  makerSeeds={makerSeeds}
                  lit={hoveredKey === item.changeKey}
                  onHover={setHoveredKey}
                  onOpen={openChange}
                />
              ))}
              {openItems.length === 0 ? <p className="changes-sm">Nothing is here now.</p> : null}
            </div>
          </StageRings>
        ) : null}

        <div className="changes-tiles">
          {inProgressCount > 0 ? (
            <BranchesTile
              name="In progress"
              says={branchesWord(inProgressCount)}
              drawing="gathering"
              open={showInProgress}
              onPress={() => setShowInProgress((open) => !open)}
            />
          ) : null}
          {snapshot.olderBranchesCount > 0 ? (
            <BranchesTile
              name="Older branches"
              says={`${snapshot.olderBranchesCount}, quiet for a while`}
              drawing="fading"
              open={showOlder}
              onPress={toggleOlderBranches}
            />
          ) : null}
          <BranchesTile name="History" says="Everything so far" drawing="opening" onPress={() => navigateScope("all")} />
        </div>

        {showInProgress && inProgressCount > 0 ? (
          <section className="changes-more" aria-label="In progress">
            <h2>In progress <i>{inProgressCount}</i></h2>
            {visibleInProgress.map((item) => (
              <ChangeRow
                key={item.changeKey}
                change={item}
                makerSeeds={makerSeeds}
                onOpen={openChange}
              />
            ))}
            {snapshot.branchesNextCursor ? (
              <button
                type="button"
                className="changes-link changes-link-all"
                disabled={snapshot.loadingMoreBranches}
                onClick={() => void loadMoreBranches()}
              >
                {snapshot.loadingMoreBranches ? "Loading…" : "Show more branches"}
              </button>
            ) : null}
          </section>
        ) : null}

        {showOlder && snapshot.olderBranchesCount > 0 ? (
          <section className="changes-more" aria-label="Older branches">
            <h2>Older branches <i>{snapshot.olderBranchesCount}</i></h2>
            {olderRows}
          </section>
        ) : null}
      </div>
    </div>
  );
}
