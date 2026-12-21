// a folder's approvals are the single-page viewer's, bound to the same file, label and hash.
import { describe, expect, it, vi } from "vitest";
import type { PersistedActionItem } from "@/runtime/types/projects";
import type { ReviewFile } from "@/runtime/types/reviews";
import { buildMockupApprovalLink } from "../mockupApproval";
import { findSiblingVersions } from "../mockupVersions";
import { folderApprovalLink, folderApprovals, folderPageState, folderScopeKey, folderVersionLabel } from "./folderApproval";
import { folderRoot, folderRun } from "./designRunTestRun";

const secondRevision = `${folderRoot}/peek-v2.html`;
const ticket = (links: object[] = []) => ({
  id: "uuid-1", ref: "T-1", title: "Peek", egregoreProjectId: "p1", updatedAt: 5, boardLinks: links,
}) as unknown as PersistedActionItem;
// The link the single-page Approve wrote (MockupsSurface handleApprove → buildMockupApprovalLink).
const legacyLink = (path: string, version: string, sourceHash: string, approved = true) => ({
  id: "l", fromId: "uuid-1", kind: "documented_by", toType: "document", state: "active", createdAt: 1, updatedAt: 1,
  toRef: path, toVersion: version, metadata: { docType: "mockup", docKind: "mockup", approved, sourceHash, approvedAt: "2026-12-16T00:00:00.000Z" },
});
const file = (...hashes: string[]) => ({ path: "", versions: hashes.map((source_hash, i) => ({ number: i + 1, source_hash })) }) as unknown as ReviewFile;

describe("folder approvals", () => {
  it("labels a page as the single-page header does: its -vN tag until a review edit, then its review version", () => {
    // The single-page viewer reads siblings from the folder listing; the same names give the same tag.
    const names = folderRun.revisions.map((r) => ({ name: r.boards[0]!.entry, path: `${folderRoot}/${r.boards[0]!.entry}` }));
    expect(findSiblingVersions(secondRevision, names).find((s) => s.isCurrent)?.tag).toBe("v2");
    expect(folderVersionLabel(secondRevision, [{ number: 1 }], folderRun, folderRoot)).toBe("v2");
    expect(folderVersionLabel(secondRevision, [{ number: 1 }, { number: 2 }, { number: 3 }], folderRun, folderRoot)).toBe("v3");
    // an edit is read after the version it came from, so it is labelled as that version's edit.
    expect(folderVersionLabel(`${folderRoot}/peek-v2-edit-1.html`, [{ number: 1 }], folderRun, folderRoot)).toBe("v2 edit 1");
  });

  it("shows an existing single-page approval on its board, and a later edit supersedes it", async () => {
    const t = ticket([legacyLink(secondRevision, "v2", "h2")]);
    const open = vi.fn(async () => file("h2"));
    const shown = await folderApprovals(t, folderRun, folderRoot, open);
    expect([...shown.approved]).toEqual(["peek-v2"]);
    expect(shown.superseded.size).toBe(0);
    expect(shown.history).toEqual([{ revision: "peek-v2", kind: "approved", at: "2026-12-16T00:00:00.000Z" }]);
    // Only the approved page is read.
    expect(open.mock.calls).toEqual([[secondRevision]]);
    const edited = await folderApprovals(t, folderRun, folderRoot, vi.fn(async () => file("h2", "h2-edited")));
    expect(edited.approved.size).toBe(0);
    expect([...edited.superseded]).toEqual(["peek-v2"]);
  });

  it("writes the exact link the single-page Approve writes for the same file, so approvals never fork", async () => {
    const t = ticket();
    const state = await folderPageState(vi.fn(async () => file("h2")), folderRun, folderRoot, "peek-v2");
    expect(state).toEqual({ path: secondRevision, versionLabel: "v2", sourceHash: "h2" });
    expect(folderScopeKey(state)).toBe("v2:h2");
    const now = new Date("2026-12-17T00:00:00Z");
    expect(folderApprovalLink(t, state, { approved: true, now }))
      .toEqual(buildMockupApprovalLink(t, { path: secondRevision, versionLabel: "v2", sourceHash: "h2", now }));
  });

  it("a reopen records approved: false on the same file, which no longer reads as approved", async () => {
    const t = ticket([legacyLink(secondRevision, "v2", "h2", false)]);
    const shown = await folderApprovals(t, folderRun, folderRoot, vi.fn(async () => file("h2")));
    expect(shown.approved.size + shown.superseded.size).toBe(0);
    const link = folderApprovalLink(ticket(), { path: secondRevision, versionLabel: "v2", sourceHash: "h2" },
      { approved: false, reopenedFrom: "2026-12-16T00:00:00.000Z" });
    expect(link).toMatchObject({ toRef: secondRevision, toVersion: "v2", metadata: { approved: false, previouslyApprovedAt: "2026-12-16T00:00:00.000Z" } });
  });
});
