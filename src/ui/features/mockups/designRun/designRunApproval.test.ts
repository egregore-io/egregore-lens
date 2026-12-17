import { describe, expect, it } from "vitest";
import type { PersistedActionItem } from "@/runtime/types/projects";
import { buildMockupApprovalLink, mergeRunDecisions, runApprovalDecisions, runApprovalHistory } from "../mockupApproval";

const root = "/w/nexus-mockups";
const scope = (rev: string, hash: string) => `${root}/.design-run/approvals/${rev}-${hash.slice(0, 16)}.json`;
const link = (rev: string, hash: string, approved: boolean, updatedAt: number) => ({
  id: `l-${rev}-${updatedAt}`, fromId: "t", kind: "documented_by", toType: "document", toRef: scope(rev, hash),
  toVersion: rev.toUpperCase(), state: "active", createdAt: updatedAt, updatedAt,
  metadata: { docType: "mockup", approved, sourceHash: hash, approvedAt: "2026-12-16T00:00:00Z" },
});
const ticket = (links: ReturnType<typeof link>[]) =>
  ({ id: "t", ref: "T-1514", egregoreProjectId: "p", updatedAt: 5, boardLinks: links } as unknown as PersistedActionItem);

describe("design run approvals (6.1)", () => {
  it("writes one immutable scope per approval through the typed documented_by link", () => {
    const written = buildMockupApprovalLink(ticket([]), { path: scope("c3", "a".repeat(64)), versionLabel: "C3", sourceHash: "a".repeat(64) });
    expect(written).toMatchObject({ kind: "documented_by", toType: "document", toVersion: "C3", expectedProjectId: "p", expectedUpdatedAt: 5,
      metadata: { docType: "mockup", approved: true, sourceHash: "a".repeat(64) } });
    expect(buildMockupApprovalLink(ticket([]), { path: scope("c3", "a".repeat(64)), versionLabel: "C3", approved: false }).metadata.approved).toBe(false);
  });

  it("reads the newest decision per revision; a reopen wins over an earlier approval; other runs are ignored", () => {
    const a = "a".repeat(64), b = "b".repeat(64);
    const decisions = runApprovalDecisions(ticket([
      link("c3", a, true, 1),
      link("c3", a, false, 2),
      link("c2", b, true, 3),
      { ...link("c1", a, true, 4), toRef: `/w/other-mockups/.design-run/approvals/c1-${a.slice(0, 16)}.json` },
    ]), root);
    expect(decisions.map((d) => [d.revision, d.approved, d.hash])).toEqual([["c2", true, b], ["c3", false, a]]);
  });
});

describe("decisions written in this window (e2e: Reopen review showed Approved until reload)", () => {
  const a = "a".repeat(64);
  const from = (approved: boolean, at: string) => ({ revision: "d1", scopePath: scope("d1", a), hash: a, approved, at });
  it("a newer written decision wins over the ticket's earlier one, and an older one never does", () => {
    expect(mergeRunDecisions([from(true, "2026-12-16T08:58:42Z")], [from(false, "2026-12-16T08:59:21Z")])).toEqual([from(false, "2026-12-16T08:59:21Z")]);
    expect(mergeRunDecisions([from(false, "2026-12-16T09:00:00Z")], [from(true, "2026-12-16T08:59:21Z")])).toEqual([from(false, "2026-12-16T09:00:00Z")]);
  });
  it("adds a written decision the ticket read does not carry yet and keeps other revisions", () => {
    const c2 = { ...from(true, "2026-12-16T08:00:00Z"), revision: "c2" };
    expect(mergeRunDecisions([c2], [from(true, "2026-12-16T08:58:42Z")])).toEqual([c2, from(true, "2026-12-16T08:58:42Z")]);
  });
});

describe("Run history keeps an approval after Reopen review", () => {
  const a = "a".repeat(64);
  it("a reopen records when the reopened approval was made", () => {
    const written = buildMockupApprovalLink(ticket([]), {
      path: scope("d1", a), versionLabel: "D1", approved: false, now: new Date("2026-12-16T09:04:34Z"), reopenedFrom: "2026-12-16T09:03:58Z",
    });
    expect(written.metadata).toMatchObject({ approved: false, reopenedAt: "2026-12-16T09:04:34.000Z", previouslyApprovedAt: "2026-12-16T09:03:58Z" });
    expect(buildMockupApprovalLink(ticket([]), { path: scope("d1", a), versionLabel: "D1", reopenedFrom: "x" }).metadata).not.toHaveProperty("reopenedAt");
  });
  it("lists the approval, then the reopen, then a later approval, oldest first", () => {
    const d = { revision: "d1", scopePath: scope("d1", a), hash: a };
    expect(runApprovalHistory([{ ...d, approved: false, at: "T2", reopenedAt: "T2", previouslyApprovedAt: "T1" }]))
      .toEqual([{ revision: "d1", kind: "approved", at: "T1" }, { revision: "d1", kind: "reopened", at: "T2" }]);
    expect(runApprovalHistory([{ ...d, approved: true, at: "T3", reopenedAt: "T2", previouslyApprovedAt: "T1" }]).map((e) => e.kind))
      .toEqual(["approved", "reopened", "approved"]);
    const read = runApprovalDecisions(ticket([{ ...link("d1", a, false, 2), metadata: { docType: "mockup", approved: false, sourceHash: a,
      approvedAt: "T2", reopenedAt: "T2", previouslyApprovedAt: "T1" } } as ReturnType<typeof link>]), root);
    expect(runApprovalHistory(read).map((e) => `${e.kind} ${e.at}`)).toEqual(["approved T1", "reopened T2"]);
  });
});
