import type { ActionItemDocument, PersistedActionItem } from "@/runtime/types/projects";
import { mockupTopicFolder } from "./mockupPaths";
import { parseMockupVersionStem } from "./mockupVersions";

export type MockupReviewState = "in-review" | "approved" | "superseded";

export type MockupApprovalRecord = Readonly<{
  path: string;
  version: string;
  hash: string;
  approvedAt: string;
}>;

export function normalizeMockupPath(filePath: string): string {
  const slashed = filePath.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (slashed.length > 1 && slashed.endsWith("/")) {
    return slashed.slice(0, -1);
  }
  return slashed;
}

function splitParentAndName(normalizedPath: string): { parent: string; name: string } {
  const index = normalizedPath.lastIndexOf("/");
  if (index < 0) return { parent: "", name: normalizedPath };
  return { parent: normalizedPath.slice(0, index), name: normalizedPath.slice(index + 1) };
}

export function readMockupApproval(
  metadata: Record<string, string | number | boolean | null> | undefined,
): MockupApprovalRecord | null {
  if (!metadata) return null;
  const rawPath = metadata.mockup_approved_path;
  const rawVersion = metadata.mockup_approved_version;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return null;
  if (typeof rawVersion !== "string" || rawVersion.trim().length === 0) return null;
  const rawHash = metadata.mockup_approved_hash;
  const rawAt = metadata.mockup_approved_at;
  return {
    path: rawPath.trim(),
    version: rawVersion.trim(),
    hash: typeof rawHash === "string" ? rawHash : "",
    approvedAt: typeof rawAt === "string" ? rawAt : "",
  };
}

export function sameMockupFamily(pathA: string, pathB: string): boolean {
  const normA = normalizeMockupPath(pathA);
  const normB = normalizeMockupPath(pathB);
  if (normA === normB) return true;
  const a = splitParentAndName(normA);
  const b = splitParentAndName(normB);
  if (a.parent !== b.parent) return false;
  const parsedA = parseMockupVersionStem(a.name);
  const parsedB = parseMockupVersionStem(b.name);
  return Boolean(parsedA && parsedB && parsedA.stem === parsedB.stem);
}

export function deriveMockupState(params: {
  path: string;
  versionLabel: string;
  sourceHash?: string;
  approval: MockupApprovalRecord | null;
}): MockupReviewState {
  const { approval } = params;
  if (!approval) return "in-review";
  const samePath = normalizeMockupPath(approval.path) === normalizeMockupPath(params.path);
  const sameVersion = approval.version === params.versionLabel;
  const sameHash = !approval.hash || !params.sourceHash || approval.hash === params.sourceHash;
  if (samePath && sameVersion && sameHash) return "approved";
  return "superseded";
}

export function findTicketByIdOrRef(
  ticketId: string | undefined,
  tickets: readonly PersistedActionItem[],
): PersistedActionItem | null {
  if (!ticketId) return null;
  const needle = ticketId.trim();
  if (!needle) return null;
  const lower = needle.toLowerCase();
  return (
    tickets.find((ticket) => ticket.id === needle) ??
    tickets.find((ticket) => ticket.ref != null && ticket.ref.toLowerCase() === lower) ??
    null
  );
}

/**
 * T-1185: the tickets a mock-up belongs to by the files attached to them on the board: those with
 * this exact file attached, else those with any file attached in its `<topic>-mockups` folder, so
 * a new version (v2, v3) inherits the ticket of the one before. One ticket is the link; several
 * mean the caller asks. Tickets keep their order in `tickets`; documents of unseen tickets count
 * for nothing.
 */
export function ticketsAttachingMockup(
  path: string,
  documents: readonly ActionItemDocument[],
  tickets: readonly PersistedActionItem[],
): PersistedActionItem[] {
  const files = documents.filter((doc) => doc.kind === "file");
  const ticketsWith = (matches: (target: string) => boolean) => {
    const ids = new Set(files.filter((doc) => matches(normalizeMockupPath(doc.target))).map((doc) => doc.item_id));
    return tickets.filter(ticket => ids.has(ticket.id) ||
      ticketMockupLinks(ticket).some(link => matches(normalizeMockupPath(link.toRef))));
  };
  const shown = normalizeMockupPath(path);
  const exact = ticketsWith((target) => target === shown);
  if (exact.length > 0) return exact;
  const folder = mockupTopicFolder(shown);
  return folder ? ticketsWith((target) => mockupTopicFolder(target) === folder) : [];
}

export function ticketMockupLinks(ticket: PersistedActionItem) {
  return (ticket.boardLinks ?? []).filter(link =>
    link.fromId === ticket.id && link.state === "active" && link.toRef.trim() &&
    ["documented_by", "documents", "mockup", "approved_mockup"].includes(link.kind) &&
    ["doc", "file", "document", "mockup"].includes(link.toType) &&
    (link.kind === "approved_mockup" || link.toType === "mockup" ||
      (link.metadata.docType ?? link.metadata.docKind ?? link.metadata.doc_kind ?? link.kind) === "mockup")
  ).sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
}

export function approvalForTicket(ticket: PersistedActionItem, path: string): MockupApprovalRecord | null {
  if (ticket.boardLinks === undefined) return readMockupApproval(ticket.metadata);
  const latest = ticketMockupLinks(ticket).find(link => sameMockupFamily(link.toRef, path));
  if (!latest?.toVersion?.trim()) return null;
  const { approved, sourceHash, approvedAt } = latest.metadata;
  if (approved !== true && !(latest.kind === "approved_mockup" && approved == null)) return null;
  return {
    path: latest.toRef.trim(),
    version: latest.toVersion.trim(),
    hash: typeof sourceHash === "string" ? sourceHash : "",
    approvedAt: typeof approvedAt === "string" ? approvedAt : "",
  };
}

export function buildMockupApprovalLink(
  ticket: PersistedActionItem,
  params: { path: string; versionLabel: string; sourceHash?: string; now?: Date },
) {
  if (!ticket.egregoreProjectId || !Number.isFinite(ticket.updatedAt)) {
    throw new Error("Approval requires a project ticket with a current revision.");
  }
  if (!params.versionLabel.trim() || !params.path.trim()) throw new Error("Select a version to approve.");
  return {
    fromId: ticket.id, kind: "documented_by", toType: "document",
    toRef: params.path, toVersion: params.versionLabel,
    expectedProjectId: ticket.egregoreProjectId, expectedUpdatedAt: ticket.updatedAt,
    metadata: {
      docType: "mockup", docKind: "mockup", approved: true,
      sourceHash: params.sourceHash ?? "", approvedAt: (params.now ?? new Date()).toISOString(),
    },
  };
}
