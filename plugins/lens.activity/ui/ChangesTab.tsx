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
  type ChangeMergeBatch,
  type ChangesStore,
  type ChangeSummary,
  type ChangeTicket,
  type GateDef,
  type MergeQueueResponse,
} from "./changesStore";
import {
  formatChangeTime,
  HistoryFlowSvg,
  MakerFace,
  MakerFaces,
  ProofSummary,
  ticketTone,
} from "./changesParts";
import {
  ChangesMergeView,
  formatMergeResultFeedback,
  TargetBranchPicker,
} from "./ChangesMergeView";
import { ChangeDetailView } from "./ChangeDetailView";
import { ChangesPlace, type ShownChange } from "./ChangesPlace";
import { BranchesTile, StageRings } from "./StageRings";
import { PhoneChanges } from "./PhoneChanges";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";

type ScopeView = "gates" | "merge" | "all";

function withMergeCheck(change: ChangeSummary, text: string): string {
  return !change.merged && change.branch && change.mergeCheckStatus === "pending"
    ? `${text} · checking if merged`
    : text;
}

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
    return { text: withMergeCheck(change, change.gate.reason), stopped: false };
  }
  if (change.gate?.gateId === "done" && change.endedAt) {
    return { text: `since ${formatChangeTime(change.endedAt)}`, stopped: false };
  }
  if (change.historical) {
    return { text: change.merged ? "Earlier merge" : "Earlier branch", stopped: false };
  }
  if (!change.merged && change.branch) {
    return {
      text: withMergeCheck(change, `Branch ${change.branch}`),
      stopped: false,
    };
  }
  return { text: change.explained ? "" : "Not explained yet", stopped: false };
}

const waitsForYou = (change: ChangeSummary) =>
  change.gate?.waitingForAnswer || (change.needsYou && change.needsYou.length > 0) ? "Waits for your answer" : "You review it";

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
    parts.push(withMergeCheck(change, change.gate.reason || change.gate.gateName));
  } else if (change.inProgress && change.branch) {
    parts.push(withMergeCheck(change, `in progress · ${change.branch}`));
  } else if (!change.merged && change.branch) {
    parts.push(withMergeCheck(change, `branch ${change.branch}`));
  } else if (!change.explained) {
    parts.push("not explained yet");
  }
  if (change.mergeApproval?.label) {
    parts.push(change.mergeApproval.label);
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
          {waitsForYou(change)}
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
  openAt = "",
  onOpenChange,
}: {
  store: ChangesStore;
  projectId: string;
  /** The key of a change that is known already: its page comes first, the list is behind it. */
  openAt?: string;
  onOpenChange?: (change: ChangeSummary) => void;
}) {
  const phone = usePhoneLayout();
  const { snapshot, refresh, loadMoreMerges, loadMoreBranches, loadOlderBranches } =
    useProjectChanges(store, projectId);
  const [scope, setScope] = useState<ScopeView>("gates");
  const [makerFilter, setMakerFilter] = useState<string | null>(null);
  const [ticketFilter, setTicketFilter] = useState<string | null>(null);
  const [ticketMenuOpen, setTicketMenuOpen] = useState(false);
  const ticketWrapRef = useRef<HTMLDivElement>(null);
  const ticketTriggerRef = useRef<HTMLButtonElement>(null);
  const ticketMenuRef = useRef<HTMLDivElement>(null);
  const [chosenStage, setChosenStage] = useState<string | null>(null);
  const [showInProgress, setShowInProgress] = useState(false);
  const [showOlder, setShowOlder] = useState(false);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<ChangeSummary | null>(null);
  const [targetBranch, setTargetBranch] = useState<string | null>(null);
  const [mergeQueue, setMergeQueue] = useState<MergeQueueResponse | null>(null);
  const [mergeLoading, setMergeLoading] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeFeedback, setMergeFeedback] = useState<{
    tone: "info" | "warn";
    text: string;
    conflictingChangeKey?: string | null;
    conflictingFiles?: readonly string[];
  } | null>(null);
  // Keyed by `${repoId}|${targetBranch}|${targetOid}|${changeKey}|${headOid}` so
  // refreshing a change from H1->H2 or moving targetOid automatically clears stale ticks.
  const [checkedPins, setCheckedPins] = useState<ReadonlySet<string>>(new Set());
  const [leftOutByBranch, setLeftOutByBranch] = useState<Record<string, ReadonlySet<string>>>({});
  const mergeReqRef = useRef(0);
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
    const { branches, merges } = store.getSnapshot(projectId);
    setSelected((openAt && [...branches, ...merges].find(({ changeKey }) => changeKey === openAt)) || null);
    setTargetBranch(null);
    setMergeQueue(null);
    setMergeError(null);
    setMergeFeedback(null);
    setCheckedPins(new Set());
    setLeftOutByBranch({});
  }, [store, projectId, openAt]);

  const loadMergeQueue = (branchOverride?: string | null) => {
    if (typeof store.readMergeQueue !== "function" || snapshot.repos.length === 0) return;
    const reqId = ++mergeReqRef.current;
    const requestedBranch = branchOverride !== undefined ? branchOverride : targetBranch;
    setMergeLoading(true);
    setMergeError(null);
    void store
      .readMergeQueue(projectId, {
        repoId: snapshot.repos[0]?.id ?? null,
        targetBranch: requestedBranch,
      })
      .then((res) => {
        if (mergeReqRef.current !== reqId) return;
        if (res && Array.isArray(res.ready)) {
          setMergeQueue(res);
          setMergeError(null);
          if (res.targetBranch && requestedBranch === null) {
            setTargetBranch(res.targetBranch);
          }
        }
      })
      .catch((err) => {
        if (mergeReqRef.current !== reqId) return;
        setMergeError(
          err instanceof Error && err.message
            ? err.message
            : "Could not read merge queue for this branch.",
        );
      })
      .finally(() => {
        if (mergeReqRef.current === reqId) setMergeLoading(false);
      });
  };

  useEffect(() => {
    if (snapshot.repos.length === 0 || typeof store.readMergeQueue !== "function") return;
    loadMergeQueue(targetBranch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, snapshot.repos.length, snapshot.repos[0]?.id, targetBranch]);

  useEffect(() => {
    if (typeof store.subscribeProjectEvents !== "function" || typeof store.readMergeQueue !== "function") {
      return;
    }
    return store.subscribeProjectEvents(projectId, () => {
      if (snapshot.repos.length > 0) loadMergeQueue(targetBranch);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, projectId, snapshot.repos.length, targetBranch]);

  const activeTargetBranch = targetBranch || mergeQueue?.targetBranch || "";
  const mergeQueueStale =
    mergeLoading ||
    Boolean(mergeError) ||
    !mergeQueue ||
    (Boolean(targetBranch) && mergeQueue.targetBranch !== targetBranch);

  const checkPinFor = (item: ChangeSummary): string | null => {
    if (!mergeQueue || !mergeQueue.repoId || !mergeQueue.targetBranch || !mergeQueue.targetOid) {
      return null;
    }
    const headOid = (item.branchTipOid || item.oid || "").trim().toLowerCase();
    if (!headOid) return null;
    return `${mergeQueue.repoId}|${mergeQueue.targetBranch}|${mergeQueue.targetOid.toLowerCase()}|${item.changeKey}|${headOid}`;
  };

  const checkedForBranch = useMemo(() => {
    const out = new Set<string>();
    if (!mergeQueue || mergeQueueStale || !Array.isArray(mergeQueue.ready)) return out;
    for (const item of mergeQueue.ready) {
      const pin = checkPinFor(item);
      if (pin && checkedPins.has(pin)) out.add(item.changeKey);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mergeQueue, mergeQueueStale, checkedPins]);

  const leftOutForBranch = leftOutByBranch[activeTargetBranch] ?? new Set<string>();

  const toggleCheckedForBranch = (changeKey: string) => {
    if (!mergeQueue || mergeQueueStale || !Array.isArray(mergeQueue.ready)) return;
    const item = mergeQueue.ready.find((entry) => entry.changeKey === changeKey);
    if (!item) return;
    const pin = checkPinFor(item);
    if (!pin) return;
    setCheckedPins((prev) => {
      const next = new Set(prev);
      if (next.has(pin)) next.delete(pin);
      else next.add(pin);
      return next;
    });
  };

  const toggleLeftOutForBranch = (changeKey: string) => {
    if (!activeTargetBranch || mergeQueueStale) return;
    setLeftOutByBranch((prev) => {
      const nextSet = new Set(prev[activeTargetBranch] ?? []);
      if (nextSet.has(changeKey)) nextSet.delete(changeKey);
      else nextSet.add(changeKey);
      return { ...prev, [activeTargetBranch]: nextSet };
    });
  };

  const handleSelectTargetBranch = (branchName: string) => {
    setMergeFeedback(null);
    setMergeError(null);
    setTargetBranch(branchName);
  };

  const runMerge = async (
    items: readonly ChangeSummary[],
    mode: "walkthrough" | "approve_all",
  ) => {
    if (
      !mergeQueue ||
      mergeQueueStale ||
      !mergeQueue.targetBranch ||
      !mergeQueue.targetOid ||
      items.length === 0 ||
      typeof store.executeMerge !== "function"
    ) {
      return;
    }
    setMergeBusy(true);
    setMergeFeedback(null);
    try {
      const expectedHeadOids: Record<string, string> = {};
      const changeKeys: string[] = [];
      for (const item of items) {
        const tip = (item.branchTipOid || item.oid || "").trim();
        if (!tip) continue;
        changeKeys.push(item.changeKey);
        expectedHeadOids[item.changeKey] = tip;
      }
      if (changeKeys.length === 0) return;
      const res = await store.executeMerge(projectId, {
        repoId: mergeQueue.repoId || null,
        targetBranch: mergeQueue.targetBranch,
        expectedTargetOid: mergeQueue.targetOid,
        changeKeys,
        expectedHeadOids,
        checkedKeys:
          mode === "walkthrough"
            ? items.filter((item) => checkedForBranch.has(item.changeKey)).map((item) => item.changeKey)
            : [],
        mode,
      });
      if (res.queue) setMergeQueue(res.queue);
      setMergeFeedback(formatMergeResultFeedback(res));
      if (res.status === "merged") {
        setCheckedPins((prev) => {
          const prefix = `${mergeQueue.repoId}|${mergeQueue.targetBranch}|`;
          const next = new Set<string>();
          for (const pin of prev) {
            if (!pin.startsWith(prefix)) next.add(pin);
          }
          return next;
        });
        setLeftOutByBranch((prev) => ({ ...prev, [mergeQueue.targetBranch]: new Set() }));
      }
    } catch (err) {
      setMergeFeedback({
        tone: "warn",
        text: err instanceof Error ? err.message : "Could not merge into branch.",
      });
    } finally {
      setMergeBusy(false);
    }
  };

  const handleUndoBatch = async (batch: ChangeMergeBatch) => {
    if (mergeQueueStale || typeof store.undoMerge !== "function") return;
    setMergeBusy(true);
    setMergeFeedback(null);
    try {
      const res = await store.undoMerge(projectId, batch.batchId);
      if (res.queue) setMergeQueue(res.queue);
      setMergeFeedback(formatMergeResultFeedback(res));
    } catch (err) {
      setMergeFeedback({
        tone: "warn",
        text: err instanceof Error ? err.message : "Could not undo merge.",
      });
    } finally {
      setMergeBusy(false);
    }
  };

  useEffect(() => {
    const node = rootRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const update = () => setNarrowRail(node.getBoundingClientRect().width < 640);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!ticketMenuOpen) return;
    ticketMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    const onPointerDown = (event: MouseEvent) => {
      if (ticketWrapRef.current && !ticketWrapRef.current.contains(event.target as Node)) {
        setTicketMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [ticketMenuOpen]);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (ticketMenuOpen) {
      event.preventDefault();
      event.stopPropagation();
      setTicketMenuOpen(false);
      ticketTriggerRef.current?.focus({ preventScroll: true });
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
          backLabel={scope === "all" ? "History" : scope === "merge" ? "Merge" : "Changes"}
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

  if (scope === "merge") {
    return (
      <div className="changes-tab changes-merge-wrap" ref={rootRef} tabIndex={-1} onKeyDown={handleTabKeyDown}>
        <PageMotion key="pages" page="merge" depth={1} />
        <ChangesMergeView
          queue={mergeQueue}
          requestedBranch={activeTargetBranch}
          loading={mergeLoading}
          loadError={mergeError}
          stale={mergeQueueStale}
          busy={mergeBusy}
          makerSeeds={makerSeeds}
          feedback={mergeFeedback}
          checkedKeys={checkedForBranch}
          leftOutKeys={leftOutForBranch}
          onToggleChecked={toggleCheckedForBranch}
          onToggleLeftOut={toggleLeftOutForBranch}
          onSelectTargetBranch={handleSelectTargetBranch}
          onRefresh={() => loadMergeQueue(targetBranch)}
          onBack={() => navigateScope("gates")}
          onOpenChange={openChange}
          onMergeSelected={(included) => void runMerge(included, "walkthrough")}
          onUndoBatch={(batch) => void handleUndoBatch(batch)}
        />
      </div>
    );
  }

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
            <div className="changes-tkf" ref={ticketWrapRef}>
              <button
                ref={ticketTriggerRef}
                type="button"
                aria-expanded={ticketMenuOpen}
                aria-haspopup="menu"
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
                <div
                  ref={ticketMenuRef}
                  className="changes-menu"
                  role="menu"
                  aria-label="Filter by ticket"
                  onKeyDown={(event) => {
                    const items = Array.from(
                      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
                    );
                    if (items.length === 0) return;
                    const current = items.indexOf(document.activeElement as HTMLButtonElement);
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      items[(current + 1 + items.length) % items.length]?.focus();
                    } else if (event.key === "ArrowUp") {
                      event.preventDefault();
                      items[(current - 1 + items.length) % items.length]?.focus();
                    } else if (event.key === "Home") {
                      event.preventDefault();
                      items[0]?.focus();
                    } else if (event.key === "End") {
                      event.preventDefault();
                      items[items.length - 1]?.focus();
                    }
                  }}
                >
                  {ticketsForHistory.map(({ ticket, count }) => (
                    <button
                      key={ticket.ref}
                      type="button"
                      role="menuitem"
                      className="changes-menu-item"
                      onClick={() => {
                        setTicketFilter(ticket.ref);
                        setTicketMenuOpen(false);
                        ticketTriggerRef.current?.focus({ preventScroll: true });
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

  const readyToMerge = mergeQueueStale ? [] : (mergeQueue?.ready ?? []);
  const mergeTargetBranches = mergeQueue?.targetBranches ?? snapshot.repos[0]?.targetBranches ?? [];
  const latestMergeBatch = mergeQueueStale ? null : (mergeQueue?.recentBatches?.[0] ?? null);

  const headline = readyToMerge.length > 0
    ? `${readyToMerge.length} ${readyToMerge.length === 1 ? "change" : "changes"} ready to merge`
    : onTheirWay.length > 0
      ? `${onTheirWay.length} ${onTheirWay.length === 1 ? "change" : "changes"} on the way`
      : "No changes on the way";
  const keys = (
    <>
      {activeTargetBranch && mergeTargetBranches.length > 0 ? (
        <TargetBranchPicker
          targetBranch={activeTargetBranch}
          branches={mergeTargetBranches}
          disabled={mergeBusy}
          onSelect={handleSelectTargetBranch}
        />
      ) : null}
      {readyToMerge.length > 0 ? (
        <>
          <button
            type="button"
            className="changes-btn"
            disabled={mergeBusy || mergeQueueStale}
            onClick={() => void runMerge(readyToMerge, "approve_all")}
          >
            {mergeBusy ? "Merging…" : "Approve all"}
          </button>
          <button
            type="button"
            className="changes-btn changes-btn-main"
            disabled={mergeQueueStale}
            onClick={() => navigateScope("merge")}
          >
            <span>Go through them</span>
            <ArrowRight className="changes-ico" aria-hidden="true" />
          </button>
        </>
      ) : latestMergeBatch ? (
        <button
          type="button"
          className="changes-btn"
          disabled={mergeQueueStale}
          onClick={() => navigateScope("merge")}
        >
          <span>Merge view</span>
        </button>
      ) : null}
      {!snapshot.live ? (
        <button type="button" className="changes-btn" disabled={snapshot.refreshing} onClick={refresh}>
          <RefreshCw className="changes-ico" aria-hidden="true" />
          <span>{snapshot.refreshing ? "Refreshing…" : "Refresh"}</span>
        </button>
      ) : null}
      {readyToMerge.length === 0 && waitingOnYou.length > 0 ? (
        <button type="button" className="changes-btn changes-btn-main" onClick={() => openChange(waitingOnYou[0]!)}>
          <span>Start</span>
          <ArrowRight className="changes-ico" aria-hidden="true" />
        </button>
      ) : null}
    </>
  );
  const notices = (
    <>
      {mergeError ? (
        <div className="changes-mg-notice changes-mg-warn" role="alert">
          <p>{mergeError}</p>
          <button type="button" className="changes-btn" onClick={() => loadMergeQueue(targetBranch)}>
            Try again
          </button>
        </div>
      ) : null}
      {mergeFeedback ? (
        <div
          className={mergeFeedback.tone === "warn" ? "changes-mg-notice changes-mg-warn" : "changes-mg-notice"}
          role={mergeFeedback.tone === "warn" ? "alert" : "status"}
        >
          <p>{mergeFeedback.text}</p>
          {mergeFeedback.conflictingChangeKey ? (
            <button type="button" className="changes-btn" onClick={() => navigateScope("merge")}>
              Open merge walkthrough
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
  const opened = (
    <>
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
    </>
  );
  const shown = (item: ChangeSummary): ShownChange => {
    const { text, stopped } = rowSubtitle(item);
    const [maker = "?"] = item.makers;
    const waits = item.gate?.turn === "You";
    return {
      key: item.changeKey,
      title: item.title,
      by: { name: maker, seed: item.agents.find(({ name }) => name === maker)?.avatarSeed ?? makerSeeds.get(maker) },
      ticket: item.tickets[0]?.ref ?? null,
      says: waits && !stopped ? waitsForYou(item) : text,
      stopped,
      waits,
      passed: item.gate?.passedGateIds ?? [],
      open: () => openChange(item),
    };
  };
  const inProgress = inProgressCount > 0
    ? { name: "In progress", says: branchesWord(inProgressCount), open: showInProgress, press: () => setShowInProgress((open) => !open) }
    : null;
  const older = snapshot.olderBranchesCount > 0
    ? { name: "Older branches", says: `${snapshot.olderBranchesCount}, quiet for a while`, open: showOlder, press: toggleOlderBranches }
    : null;
  const history = { name: "History", says: "Everything so far", press: () => navigateScope("all") };
  const given = {
    headline,
    stages: snapshot.gates.map(({ id, name, kind }) => {
      const changes = (byGate.get(id) ?? []).map(shown);
      return { id, name, kind, changes: [...changes.filter(({ waits }) => waits), ...changes.filter(({ waits }) => !waits)] };
    }),
    ways: [inProgress, older, history].filter((way) => way !== null),
  };

  if (phone) return (
    <div className="changes-tab" ref={rootRef} tabIndex={-1} onKeyDown={handleTabKeyDown}>
      <PhoneChanges stages={snapshot.gates.map((gate) => ({ id: gate.id, name: gate.name, items: byGate.get(gate.id) ?? [] }))}
        subtitle={rowSubtitle} seedOf={(name) => makerSeeds.get(name)} open={openChange} notices={notices}
        merge={{ ready: readyToMerge.length, busy: mergeBusy || mergeQueueStale, all: () => void runMerge(readyToMerge, "approve_all"),
          walk: !mergeQueueStale && (readyToMerge.length > 0 || latestMergeBatch) ? () => navigateScope("merge") : undefined }}
        branch={activeTargetBranch && mergeTargetBranches.length > 0 && <TargetBranchPicker targetBranch={activeTargetBranch} branches={mergeTargetBranches} disabled={mergeBusy} onSelect={handleSelectTargetBranch} />}
        makers={makersForScope} maker={makerFilter} onMaker={setMakerFilter} history={() => navigateScope("all")} refresh={snapshot.live ? undefined : refresh}
        more={[
          { name: "In progress", count: inProgressCount, items: showInProgress ? visibleInProgress : null, open: () => setShowInProgress((open) => !open), next: snapshot.branchesNextCursor ? () => void loadMoreBranches() : undefined },
          { name: "Older branches", count: snapshot.olderBranchesCount, items: showOlder ? snapshot.olderBranches ?? [] : null, open: toggleOlderBranches, next: snapshot.olderBranchesNextCursor ? () => void loadOlderBranches(true) : undefined },
        ]} />
    </div>
  );

  return (
    <div className="changes-tab" ref={rootRef} tabIndex={-1} onKeyDown={handleTabKeyDown}>
      <PageMotion key="pages" page="gates" depth={0} />
      <ChangesPlace given={given} parts={{ Keys: keys, Notices: notices, Makers: makerChips, Opened: opened }}>
        <div className="changes-stages">
          <div className="changes-head">
            <h1>{headline}</h1>
            {keys}
          </div>
          {notices}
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
            {inProgress ? <BranchesTile {...inProgress} drawing="gathering" /> : null}
            {older ? <BranchesTile {...older} drawing="fading" /> : null}
            <BranchesTile {...history} drawing="opening" />
          </div>
          {opened}
        </div>
      </ChangesPlace>
    </div>
  );
}
