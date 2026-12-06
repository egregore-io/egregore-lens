import type { PersistedActionItem } from "@/runtime/types/projects";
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

export function formatApprovalUpdateNote(name: string, versionLabel: string, now: Date = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return `Approved ${name} ${versionLabel} · ${day}`;
}

export function buildMockupApprovalUpdate(
  ticket: PersistedActionItem,
  params: { path: string; name: string; versionLabel: string; sourceHash?: string; now?: Date },
): {
  patch: Partial<PersistedActionItem>;
  options: {
    expectedProjectId?: string;
    expectedUpdatedAt?: number;
    updateNote: string;
  };
} {
  const now = params.now ?? new Date();
  const iso = now.toISOString();
  return {
    patch: {
      metadata: {
        ...(ticket.metadata ?? {}),
        mockup_approved_path: params.path,
        mockup_approved_version: params.versionLabel,
        mockup_approved_hash: params.sourceHash ?? "",
        mockup_approved_at: iso,
      },
    } as Partial<PersistedActionItem>,
    options: {
      expectedProjectId: ticket.egregoreProjectId,
      expectedUpdatedAt: ticket.updatedAt,
      updateNote: formatApprovalUpdateNote(params.name, params.versionLabel, now),
    },
  };
}
