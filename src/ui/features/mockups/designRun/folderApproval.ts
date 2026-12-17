// T-1743: approval for a plain mock-up folder shown in the Mock-ups design. Each board is one of the
// folder's own pages, so approval stays exactly where the single-page viewer puts it: one ticket link
// per file (`toRef` the page's path, `toVersion` the version label, `sourceHash` the review version's
// source hash). Nothing is written to the folder; there is no scope file.
import type { PersistedActionItem } from "@/runtime/types/projects";
import type { ReviewFile } from "@/runtime/types/reviews";
import {
  approvalForTicket,
  buildMockupApprovalLink,
  deriveMockupState,
  normalizeMockupPath,
  type RunApprovalEvent,
} from "../mockupApproval";
import { findSiblingVersions } from "../mockupVersions";
import type { DesignRunManifest, DesignRunRevision } from "./designRunModel";

/** The page a folder board shows (every board of a folder revision is the same file). */
export function folderBoardPath(root: string, rev: DesignRunRevision): string {
  return `${root}/${rev.boards[0]!.entry}`;
}

/**
 * The version label the single-page viewer records for a page (MockupReviewHost): the filename's
 * tag (v2, v3b) while the page has no review edits and has -vN siblings, else its review version.
 */
export function folderVersionLabel(path: string, versions: readonly { number: number }[], run: DesignRunManifest, root: string): string {
  if (versions.length <= 1) {
    const entries = run.revisions.map((r) => ({ name: r.boards[0]!.entry, path: folderBoardPath(root, r) }));
    const siblings = findSiblingVersions(path, entries);
    const current = siblings.length > 1 ? siblings.find((s) => s.isCurrent) : undefined;
    if (current) return current.tag;
  }
  return `v${versions.at(-1)?.number ?? 1}`;
}

export type FolderPageState = { path: string; versionLabel: string; sourceHash: string };

/** What an approval of this page would record now: the label and hash the viewer shows for its latest version. */
export async function folderPageState(
  open: (path: string) => Promise<ReviewFile>,
  run: DesignRunManifest,
  root: string,
  revision: string,
): Promise<FolderPageState> {
  const rev = run.revisions.find((r) => r.id === revision);
  if (!rev) throw new Error("That mock-up page is no longer in this folder.");
  const path = folderBoardPath(root, rev);
  const file = await open(path);
  return { path, versionLabel: folderVersionLabel(path, file.versions, run, root), sourceHash: file.versions.at(-1)?.source_hash ?? "" };
}

/** The sheet's check value: equal before and after means the page did not change in between. */
export function folderScopeKey(state: FolderPageState): string {
  return `${state.versionLabel}:${state.sourceHash}`;
}

/** The page's own approval on the ticket (the newest link of its -vN family that names this exact file). */
export function folderPageApproval(ticket: PersistedActionItem, path: string) {
  const approval = approvalForTicket(ticket, path);
  return approval && normalizeMockupPath(approval.path) === normalizeMockupPath(path) ? approval : null;
}

/**
 * Approved and superseded pages of a folder: approved while the recorded label and hash equal the
 * page's latest (deriveMockupState, as the single-page header decides), superseded otherwise.
 * Only pages with an approval on the ticket are read.
 */
export async function folderApprovals(
  ticket: PersistedActionItem,
  run: DesignRunManifest,
  root: string,
  open: (path: string) => Promise<ReviewFile>,
): Promise<{ approved: Set<string>; superseded: Set<string>; history: RunApprovalEvent[] }> {
  const approved = new Set<string>();
  const superseded = new Set<string>();
  const history: RunApprovalEvent[] = [];
  await Promise.all(run.revisions.map(async (rev) => {
    const path = folderBoardPath(root, rev);
    const approval = folderPageApproval(ticket, path);
    if (!approval) return;
    history.push({ revision: rev.id, kind: "approved", at: approval.approvedAt });
    const now = await folderPageState(open, run, root, rev.id).catch(() => null);
    const state = now ? deriveMockupState({ path, versionLabel: now.versionLabel, sourceHash: now.sourceHash, approval }) : "superseded";
    (state === "approved" ? approved : superseded).add(rev.id);
  }));
  history.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return { approved, superseded, history };
}

/** The link the single-page Approve writes for this page (a reopen records approved: false). */
export function folderApprovalLink(
  ticket: PersistedActionItem,
  state: FolderPageState,
  opts: { approved: boolean; now?: Date; reopenedFrom?: string },
) {
  return buildMockupApprovalLink(ticket, {
    path: state.path, versionLabel: state.versionLabel, sourceHash: state.sourceHash,
    approved: opts.approved, ...(opts.now ? { now: opts.now } : {}),
    ...(opts.reopenedFrom ? { reopenedFrom: opts.reopenedFrom } : {}),
  });
}
