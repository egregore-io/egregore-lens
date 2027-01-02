import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronDown, ChevronRight, RefreshCw, RotateCcw } from "lucide-react";
import type {
  ChangeMergeApproval,
  ChangeMergeBatch,
  ChangeSummary,
  MergeExecuteResponse,
  MergeQueueResponse,
  MergeUndoResponse,
  TargetBranchOption,
} from "./changesStore";
import { formatChangeTime, MakerFace, MakerFaces } from "./changesParts";

function importanceLabel(raw: string | null | undefined): string | null {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "critical") return "Critical";
  if (clean === "normal") return "Normal";
  if (clean === "light") return "Light";
  return null;
}

function makerNames(makers: readonly string[]): string {
  const known = makers.filter((name) => name && name !== "?");
  return known.length > 0 ? known.join(", ") : "Unknown maker";
}

function reviewerOf(change: ChangeSummary): { name: string; seed?: string } | null {
  const passVerdict = change.verdicts.find((v) => v.verdict === "pass" && !v.fromBefore);
  if (passVerdict) {
    return { name: passVerdict.actorName };
  }
  if (change.reviewerName) {
    return { name: change.reviewerName, seed: change.reviewerAvatarSeed ?? undefined };
  }
  return null;
}

export function MergeApprovalLine({
  approval,
  compact = false,
}: {
  approval: ChangeMergeApproval;
  compact?: boolean;
}) {
  const [showWords, setShowWords] = useState(false);
  return (
    <div className={compact ? "changes-hw changes-hw-compact" : "changes-hw"}>
      <span className="changes-hw-text">{approval.label}.</span>
      {approval.proof ? (
        <>
          {" "}
          <button
            type="button"
            className="changes-hw-link"
            aria-expanded={showWords}
            onClick={() => setShowWords((open) => !open)}
          >
            Your words
          </button>
          {showWords ? (
            <div className="changes-hw-proof" role="note">
              <span className="changes-hw-quote">“{approval.proof.text}”</span>
              <small>
                to {approval.proof.recipient}
                {approval.proof.at ? `, ${formatChangeTime(approval.proof.at)}` : ""}
              </small>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export function TargetBranchPicker({
  targetBranch,
  branches,
  disabled = false,
  onSelect,
}: {
  targetBranch: string;
  branches: readonly TargetBranchOption[];
  disabled?: boolean;
  onSelect: (branchName: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const activeItem =
      menu?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]:not(:disabled)') ??
      menu?.querySelector<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)');
    activeItem?.focus({ preventScroll: true });
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (!targetBranch || branches.length === 0) return null;

  return (
    <div className="changes-bp" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="changes-btn changes-bp-btn"
        aria-expanded={open}
        aria-haspopup="menu"
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span>into</span>{" "}
        <b>{targetBranch}</b>
        <ChevronDown className="changes-ico" aria-hidden="true" />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="changes-menu changes-bp-menu"
          role="menu"
          aria-label="Merge into"
          onKeyDown={(event) => {
            const items = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)'),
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
          <small className="changes-bp-head">Merge into</small>
          {branches.map((branch) => {
            const active = branch.name === targetBranch;
            return (
              <button
                key={branch.name}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className="changes-menu-item changes-bp-item"
                onClick={() => {
                  setOpen(false);
                  if (branch.name !== targetBranch) onSelect(branch.name);
                }}
              >
                <b>{branch.name}</b>
                <small>{branch.readyCount ? `${branch.readyCount} ready` : ""}</small>
                {active ? <Check className="changes-ico" aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function ChangesMergeView({
  queue,
  requestedBranch,
  loading,
  loadError,
  stale,
  busy,
  makerSeeds,
  feedback,
  checkedKeys,
  leftOutKeys,
  onToggleChecked,
  onToggleLeftOut,
  onSelectTargetBranch,
  onRefresh,
  onBack,
  onOpenChange,
  onMergeSelected,
  onUndoBatch,
}: {
  queue: MergeQueueResponse | null;
  requestedBranch: string;
  loading: boolean;
  loadError: string | null;
  stale: boolean;
  busy: boolean;
  makerSeeds: ReadonlyMap<string, string>;
  feedback: { tone: "info" | "warn"; text: string; conflictingChangeKey?: string | null; conflictingFiles?: readonly string[] } | null;
  checkedKeys: ReadonlySet<string>;
  leftOutKeys: ReadonlySet<string>;
  onToggleChecked: (changeKey: string) => void;
  onToggleLeftOut: (changeKey: string) => void;
  onSelectTargetBranch: (branchName: string) => void;
  onRefresh: () => void;
  onBack: () => void;
  onOpenChange: (change: ChangeSummary) => void;
  onMergeSelected: (included: readonly ChangeSummary[]) => void;
  onUndoBatch: (batch: ChangeMergeBatch) => void;
}) {
  const [selectedTags, setSelectedTags] = useState<ReadonlySet<string>>(new Set());
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const targetBranch = requestedBranch || queue?.targetBranch || "";
  const actionsDisabled = busy || stale;
  const ready = stale ? [] : (queue?.ready ?? []);
  const recentBatches = stale ? [] : (queue?.recentBatches ?? []);
  const recentMerged = stale ? [] : (queue?.recentMerged ?? []);
  const latestBatch = recentBatches[0] ?? null;

  useEffect(() => {
    setSelectedTags(new Set());
    setExpandedKey(null);
  }, [targetBranch]);

  const showingDone = ready.length === 0 && recentMerged.length > 0;
  const sourceItems = showingDone ? recentMerged : ready;

  const itemTags = (item: ChangeSummary): string[] => {
    const labels: string[] = [];
    const imp = importanceLabel(item.importance ?? item.tag);
    if (imp) labels.push(imp);
    for (const tag of item.tags ?? []) {
      const clean = tag.trim();
      if (clean && !labels.includes(clean)) labels.push(clean);
    }
    if (showingDone && item.mergeApproval?.label && !labels.includes(item.mergeApproval.label)) {
      labels.push(item.mergeApproval.label);
    }
    return labels;
  };

  const allFilterChips = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of sourceItems) {
      for (const label of itemTags(item)) {
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
    }
    return [...counts.entries()];
  }, [sourceItems, showingDone]);

  const filteredItems = useMemo(() => {
    if (selectedTags.size === 0) return sourceItems;
    return sourceItems.filter((item) => {
      const tags = itemTags(item);
      for (const want of selectedTags) {
        if (!tags.includes(want)) return false;
      }
      return true;
    });
  }, [sourceItems, selectedTags, showingDone]);

  const toggleTag = (tag: string) => {
    setSelectedTags((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
  };

  const includedReady = ready.filter((item) => !leftOutKeys.has(item.changeKey));
  const checkedIncluded = includedReady.filter((item) => checkedKeys.has(item.changeKey)).length;
  const uncheckedIncluded = includedReady.length - checkedIncluded;
  const leftOutCount = ready.length - includedReady.length;

  const heading = loading && stale
    ? `Reading ${targetBranch || "merge queue"}…`
    : loadError
      ? `Could not read ${targetBranch || "branch"}`
      : ready.length > 0
        ? `${ready.length} ${ready.length === 1 ? "change" : "changes"} ready`
        : latestBatch
          ? `${latestBatch.changeKeys.length} ${latestBatch.changeKeys.length === 1 ? "change is" : "changes are"} in`
          : "Nothing is ready for this branch";

  return (
    <div className="changes-mg-wrap">
      <div className="changes-crumb-bar">
        <button type="button" className="changes-crumb" onClick={onBack}>
          <ArrowLeft className="changes-ico" aria-hidden="true" />
          <span>Changes</span>
        </button>
        <ChevronRight className="changes-ico changes-crumb-sep" aria-hidden="true" />
        <span className="changes-crumb-here">Merge</span>
        <button
          type="button"
          className="changes-btn changes-refresh-btn"
          disabled={loading || busy}
          onClick={onRefresh}
        >
          <RefreshCw className="changes-ico" aria-hidden="true" />
          <span>{loading ? "Refreshing…" : "Refresh"}</span>
        </button>
      </div>

      <div className="changes-mg-head">
        <h1>{heading}</h1>
        {queue ? (
          <TargetBranchPicker
            targetBranch={targetBranch}
            branches={queue.targetBranches}
            disabled={busy}
            onSelect={onSelectTargetBranch}
          />
        ) : null}
      </div>

      {loadError ? (
        <div className="changes-mg-notice changes-mg-warn" role="alert">
          <p>{loadError}</p>
          <button type="button" className="changes-btn" disabled={loading} onClick={onRefresh}>
            Try again
          </button>
        </div>
      ) : null}

      {feedback ? (
        <div
          className={feedback.tone === "warn" ? "changes-mg-notice changes-mg-warn" : "changes-mg-notice"}
          role={feedback.tone === "warn" ? "alert" : "status"}
        >
          <p>{feedback.text}</p>
          {feedback.conflictingFiles && feedback.conflictingFiles.length > 0 ? (
            <ul className="changes-mg-conflicts">
              {feedback.conflictingFiles.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
          ) : null}
          {feedback.conflictingChangeKey && !leftOutKeys.has(feedback.conflictingChangeKey) ? (
            <button
              type="button"
              className="changes-btn"
              onClick={() => onToggleLeftOut(feedback.conflictingChangeKey!)}
            >
              Leave conflicting change out
            </button>
          ) : null}
        </div>
      ) : null}

      {allFilterChips.length > 0 ? (
        <div className="changes-mg-tags" role="group" aria-label="Show only">
          {allFilterChips.map(([label, count]) => (
            <button
              key={label}
              type="button"
              aria-pressed={selectedTags.has(label)}
              onClick={() => toggleTag(label)}
            >
              <span>{label}</span>
              <small>{count}</small>
            </button>
          ))}
        </div>
      ) : null}

      {filteredItems.length > 0 ? (
        <div className="changes-mg-list">
          {filteredItems.map((item) => {
            const isOpen = expandedKey === item.changeKey;
            const isLeftOut = !showingDone && leftOutKeys.has(item.changeKey);
            const isChecked = !showingDone && checkedKeys.has(item.changeKey);
            const reviewer = reviewerOf(item);
            const imp = importanceLabel(item.importance ?? item.tag);

            return (
              <section
                key={item.changeKey}
                className={`changes-mr${isOpen ? " is-open" : ""}${isLeftOut ? " is-out" : ""}`}
              >
                <div className="changes-mrt">
                  {!showingDone ? (
                    <button
                      type="button"
                      className="changes-mr-check"
                      aria-pressed={isChecked}
                      aria-label={`Checked: ${item.title}`}
                      title="I checked this"
                      disabled={actionsDisabled}
                      onClick={() => onToggleChecked(item.changeKey)}
                    >
                      {isChecked ? <Check className="changes-ico" aria-hidden="true" /> : null}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="changes-mrb"
                    aria-expanded={isOpen}
                    onClick={() => setExpandedKey((cur) => (cur === item.changeKey ? null : item.changeKey))}
                  >
                    <span className="changes-mrb-main">
                      <b>{item.title}</b>
                      <small>
                        <MakerFaces makers={item.makers} agents={item.agents} max={3} small />
                        <span>{makerNames(item.makers)}</span>
                        {reviewer ? (
                          <>
                            <i>reviewed by</i>
                            <MakerFace
                              name={reviewer.name}
                              seed={reviewer.seed ?? makerSeeds.get(reviewer.name)}
                              small
                            />
                            <span>{reviewer.name}</span>
                          </>
                        ) : null}
                      </small>
                    </span>
                    <span className="changes-tgc">
                      {isLeftOut ? (
                        <span className="changes-lv">Left out</span>
                      ) : imp ? (
                        <span className={`changes-lv changes-lv-${imp.toLowerCase()}`}>{imp}</span>
                      ) : null}
                      {(item.tags ?? []).map((tag) => (
                        <span key={tag} className="changes-tg">
                          {tag}
                        </span>
                      ))}
                    </span>
                    <ChevronDown className="changes-ico changes-mr-chev" aria-hidden="true" />
                  </button>
                </div>

                {showingDone && item.mergeApproval ? (
                  <div className="changes-mr-hw">
                    <MergeApprovalLine approval={item.mergeApproval} compact />
                  </div>
                ) : null}

                {isOpen ? (
                  <div className="changes-mrd">
                    {item.summary || item.explanation ? <p>{item.summary || item.explanation}</p> : null}
                    {item.before || item.now ? (
                      <div className="changes-mg-ba">
                        <div>
                          <h3>Before</h3>
                          <p>{item.before || "Not described."}</p>
                        </div>
                        <div>
                          <h3>Now</h3>
                          <p>{item.now || "Not described."}</p>
                        </div>
                      </div>
                    ) : null}
                    <div className="changes-mg-acts">
                      <button type="button" className="changes-btn" onClick={() => onOpenChange(item)}>
                        Open the change
                      </button>
                      {!showingDone ? (
                        <button
                          type="button"
                          className="changes-btn"
                          disabled={actionsDisabled}
                          onClick={() => onToggleLeftOut(item.changeKey)}
                        >
                          {isLeftOut ? "Take it along" : "Leave it out"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      ) : (
        <p className="changes-sm">
          {selectedTags.size > 0
            ? "No changes match the chosen filters."
            : "Nothing is ready for this branch."}
        </p>
      )}

      {ready.length > 0 ? (
        <footer className="changes-mg-foot">
          <span>
            <b>{checkedIncluded} checked by you</b>, {uncheckedIncluded} approved with no further review
            {leftOutCount > 0 ? ` · ${leftOutCount} left out` : ""}
          </span>
          <button
            type="button"
            className="changes-btn changes-btn-main"
            disabled={actionsDisabled || includedReady.length === 0 || !targetBranch}
            onClick={() => onMergeSelected(includedReady)}
          >
            {busy ? "Merging…" : `Merge ${includedReady.length} into ${targetBranch}`}
          </button>
        </footer>
      ) : null}

      {latestBatch ? (
        <section className="changes-mg-batch" aria-label="Latest merge batch">
          <div className="changes-mg-batch-row">
            <span>
              Last merge into <b>{latestBatch.targetBranch}</b> ({latestBatch.changeKeys.length}{" "}
              {latestBatch.changeKeys.length === 1 ? "change" : "changes"}, {latestBatch.afterOid.slice(0, 7)})
            </span>
            <button
              type="button"
              className="changes-btn"
              disabled={actionsDisabled || !latestBatch.canUndo}
              title={
                latestBatch.canUndo
                  ? `Restore ${latestBatch.targetBranch} back to ${latestBatch.beforeOid.slice(0, 7)}`
                  : `${latestBatch.targetBranch} has moved since this merge`
              }
              onClick={() => onUndoBatch(latestBatch)}
            >
              <RotateCcw className="changes-ico" aria-hidden="true" />
              <span>Undo merge</span>
            </button>
          </div>
          {!latestBatch.canUndo ? (
            <p className="changes-sm">
              {latestBatch.targetBranch} moved since this merge — undo is disabled so newer commits are kept.
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

export function formatMergeResultFeedback(
  result: MergeExecuteResponse | MergeUndoResponse,
): { tone: "info" | "warn"; text: string; conflictingChangeKey?: string | null; conflictingFiles?: readonly string[] } {
  if (result.status === "merged") {
    const count = result.mergedCount ?? result.batch?.changeKeys.length ?? 0;
    return {
      tone: "info",
      text: `Merged ${count} ${count === 1 ? "change" : "changes"} into ${result.targetBranch}.`,
    };
  }
  if (result.status === "undone") {
    return {
      tone: "info",
      text: `Undid merge into ${result.targetBranch}. Changes returned to Merge.`,
    };
  }
  return {
    tone: "warn",
    text: result.message || `Could not update ${result.targetBranch}.`,
    conflictingChangeKey: "conflictingChangeKey" in result ? result.conflictingChangeKey : null,
    conflictingFiles: "conflictingFiles" in result ? result.conflictingFiles : undefined,
  };
}
