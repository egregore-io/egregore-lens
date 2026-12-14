import { Eye } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { FileChip } from "@/ui/extensions/host";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { actionDisplayTitle, statusLabel, taskType, type ActionItem } from "./actionBoardModel";
import { activeBoardLinks, hasHold, mockupProgress, needsMockup, possiblyStuck, updateLine } from "./actionBoardListModel";
import { itemKind } from "./actionBoardColumns";
import "./board-progress.css";

/** The active round's reviewed_by link, independent of the ticket's owner. */
export function LinkedReviewer({ reviewer }: { reviewer: string }) {
  return <span className="lens-abl-own" data-reviewer-link="true" title={`Reviewer (linked): ${reviewer}`}>
    <span className="lens-abl-oav">
      <Identicon seed={reviewer} className="lens-abl-av" />
      <i className="lens-abl-rv lens-identity-signal" aria-hidden="true"><Eye /></i>
    </span>
    <span className="lens-abl-nm">{reviewer}</span>
  </span>;
}

const stepKey = (text: string) => text.toLowerCase().replace(/[\s_-]/g, "");
const stepVerbs: Record<string, string> = {
  build: "built", test: "tested", review: "reviewed", merge: "merged", deploy: "deployed",
  accept: "accepted", approve: "approved", start: "started", turnover: "turnedover",
};

function currentStep(item: ActionItem, links: ReturnType<typeof activeBoardLinks>): string {
  const phase = itemKind(item);
  if (phase === "done") return item.egregoreProjectId ? "accepted" : "done";
  if (item.currentStep?.trim()) {
    const key = stepKey(item.currentStep);
    return stepVerbs[key] ?? key;
  }
  const passed = item.activeReview?.verdict?.toUpperCase() === "PASS";
  if (!item.egregoreProjectId) return passed ? "reviewed" : phase === "review" ? "turnedover" : phase === "active" ? "started" : "";
  if (links.some(link => link.kind === "shipped_in" && link.toType === "release")) return "deployed";
  if (links.some(link => link.kind === "implemented_in" && link.toType === "merge_commit")) return "merged";
  if (passed) return "reviewed";
  if (links.some(link => link.kind === "tested_by" && link.toType === "test_case" &&
    link.metadata.passed === true)) return "tested";
  if (links.some(link => (link.kind === "implemented_in" && link.toType === "pin") ||
    (link.kind === "built_by" && link.toType === "build_run" && link.metadata.state === "succeeded"))) return "built";
  return mockupProgress(item);
}

export function BoardMarks({ item, withProgress }: { item: ActionItem; withProgress?: boolean }) {
  return <span className="lens-board-marks">
    <span data-board-type={taskType(item)?.toLowerCase() || "ticket"}>{taskType(item) || "Ticket"}</span>
    {item.metadata.ui_part && <span>{item.metadata.ui_part}</span>}
    {hasHold(item) && !(withProgress && item.activeReview?.verdict?.toUpperCase() === "HOLD") && <strong>HOLD</strong>}
    {possiblyStuck(item) && <b>Possibly stuck</b>}
  </span>;
}

export function BoardProgress({ item, subtasks = [], compact, list, card }: {
  item: ActionItem; subtasks?: readonly ActionItem[]; compact?: boolean; list?: boolean; card?: boolean;
}) {
  const data = item.metadata;
  const review = item.activeReview;
  const update = updateLine(item);
  const steps = !item.egregoreProjectId ? ["Started", "Turned over", "Reviewed", "Done"] : [
    ...(/^(ui|both)$/i.test(String(data.ui_part)) ? ["Mock-up ready", "Approved"] : []),
    "Built", "Tested", "Reviewed", "Merged", "Deployed", "Accepted",
  ];
  const links = activeBoardLinks(item);
  const current = currentStep(item, links);
  const work = (type: string) => links.find(link => link.kind === "implemented_in" && link.toType === type);
  const folder = work("worktree");
  const path = folder?.toRef;
  const folderName = path?.split(/[\\/]/).filter(Boolean).pop() || "Folder";
  const branchLink = work("branch");
  const branch = branchLink?.toRef || item.branch;
  const ahead = branchLink?.metadata.commitsAhead ?? folder?.metadata.commitsAhead;
  const hash = work("pin")?.toRef || review?.pin || "";
  const pin = /^[0-9a-f]{7,64}$/i.test(hash) ? hash.slice(0, 8) : "";
  return <span className="lens-board-progress">
    {update && item.latestUpdate && <span className="lens-board-update" title={card ? update + " · " + formatRelativeTime(item.latestUpdate.createdAt) : update}>
      <span>{update}</span>{!card && <small>{formatRelativeTime(item.latestUpdate.createdAt)}</small>}
    </span>}
    {needsMockup(item) && <span>Mock-up needed</span>}
    {!list && <span className="lens-board-steps" role="img" aria-label={steps.map(step =>
      stepKey(step) === current ? step + " (current)" : step).join(" → ")}>
      {steps.map(step => <i key={step} title={step} data-current={stepKey(step) === current || undefined} />)}
    </span>}
    {review && <span className="lens-board-review-summary" data-verdict={review.verdict?.toUpperCase()}>
      <span>{card ? "Round" : "Review round"} {review.round}{review.verdict && " · " + review.verdict}</span>
      {review.holdCount != null && !(card && review.verdict?.toUpperCase() === "HOLD" && review.holdCount === 1) &&
        <span>{review.holdCount} {review.holdCount === 1 ? "HOLD" : "HOLDs"}</span>}
      {review.holdReasons?.map((reason, index) => <span key={index} className="lens-board-hold-tag">{reason}</span>)}
    </span>}
    {!compact && <>
      {(branch || path || pin) && <span className="lens-board-work">
        {branch && <span>{branch}</span>}
        {path && <FileChip path={path} written={folderName} label={folderName} />}
        {typeof ahead === "number" && Number.isSafeInteger(ahead) && ahead >= 0 && <span>+{ahead}</span>}
        {pin && <code>{pin}</code>}
      </span>}
      {subtasks.length <= 3 && subtasks.map(child =>
        <span key={child.id}>{statusLabel(child.status, child)} · {actionDisplayTitle(child)}</span>)}
    </>}
  </span>;
}
