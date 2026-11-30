import { useMemo } from "react";
import type {
  ProjectRuntimeLinkActions,
  RuntimeLinkReceipt,
  RuntimeLinkRefusal,
  RuntimeLinkResult,
} from "@/ports";
import { useLensRuntime, type LensProjectsRuntime } from "@/runtime";
import type {
  ProjectRuntimeLinkInput,
  ProjectRuntimeLinkMetadataValue,
  ProjectRuntimeLinkOwner,
  ProjectRuntimeLinkReceipt,
} from "@/runtime/types/projects";
import type { OwnedProjectIntegration } from "./projectDependencyState";

// Mirrors the Projects storage rules (lens/domains/projects/crud.py). Storage
// re-validates; these checks only refuse early, before anything is sent.
const LOCATOR_MAX = 512;
const LINK_ID_MAX = 128;
const TOKEN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// Unicode category Cc: U+0000-U+001F and U+007F-U+009F.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const OWNER_KEYS = new Set(["provider_id", "integration_id", "providerId", "integrationId"]);

export type ProjectRuntimeLinkStorage = Pick<
  LensProjectsRuntime,
  "addScopedRuntimeLink" | "removeScopedRuntimeLink"
>;

export type ProjectRuntimeLinkActionsInput = {
  /** Registry entry of the rendered integration: the owner stamp comes from it. */
  owned: OwnedProjectIntegration;
  projectId: string;
  storage: ProjectRuntimeLinkStorage;
  /**
   * True while the project visit these actions were built for is current.
   * The surface flips it at commit time, before its integration subtree runs
   * any commit-phase callback (see `ProjectVisitFence`).
   */
  isCurrent(): boolean;
  /**
   * Reads the project detail again after a commit. The surface's sequenced
   * reader applies the result itself, and only when it is newer than the last
   * detail it applied and still for the visit it shows, so an older hydration
   * can never replace this readback.
   */
  refreshDetail(projectId: string): Promise<unknown>;
};

function refused(
  code: Exclude<RuntimeLinkRefusal["code"], "retired">,
  message: string,
): RuntimeLinkRefusal {
  return Object.freeze({ status: "refused", code, message });
}

function retired(committed: boolean): RuntimeLinkRefusal {
  return Object.freeze({
    status: "refused",
    code: "retired",
    committed,
    message: committed
      ? "The link was written, but this project view was closed before the result returned."
      : "This project view was closed before the link request was sent.",
  });
}

function locatorProblem(value: unknown, field: string): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return `${field} must be a non-empty string`;
  }
  // Storage counts Unicode code points, not UTF-16 units.
  if (Array.from(value).length > LOCATOR_MAX) {
    return `${field} exceeds ${LOCATOR_MAX} characters`;
  }
  if (CONTROL.test(value)) return `${field} contains control characters`;
  return null;
}

function isMetadataValue(value: unknown): value is ProjectRuntimeLinkMetadataValue {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

type Checked<T> = { ok: true; value: T } | { ok: false; refusal: RuntimeLinkRefusal };

/** Snapshot only the known fields once; anything else on the input is ignored. */
function readAddInput(raw: unknown, kinds: ReadonlySet<string>): Checked<ProjectRuntimeLinkInput> {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, refusal: refused("invalid", "add expects an object") };
  }
  const input = raw as Record<string, unknown>;
  const kind = input.kind;
  const source = input.source;
  const targetId = input.targetId;
  const role = input.role;
  const metadata = input.metadata;
  if (typeof kind !== "string") {
    return { ok: false, refusal: refused("invalid", "kind must be a string") };
  }
  if (!kinds.has(kind)) {
    return {
      ok: false,
      refusal: refused("kind_not_declared", `kind "${kind}" is not declared by this integration`),
    };
  }
  const problem = locatorProblem(source, "source") ?? locatorProblem(targetId, "targetId");
  if (problem) return { ok: false, refusal: refused("invalid", problem) };
  if (role !== undefined && (typeof role !== "string" || !TOKEN.test(role))) {
    return { ok: false, refusal: refused("invalid", "role must be a lowercase token") };
  }
  let metadataCopy: Record<string, ProjectRuntimeLinkMetadataValue> | undefined;
  if (metadata !== undefined) {
    if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
      return { ok: false, refusal: refused("invalid", "metadata must be a flat object") };
    }
    metadataCopy = {};
    for (const [key, value] of Object.entries(metadata)) {
      if (OWNER_KEYS.has(key)) {
        return { ok: false, refusal: refused("invalid", "metadata cannot carry owner fields") };
      }
      if (!isMetadataValue(value)) {
        return { ok: false, refusal: refused("invalid", "metadata values must be primitive") };
      }
      metadataCopy[key] = value;
    }
  }
  return {
    ok: true,
    value: {
      kind,
      source: source as string,
      target_id: targetId as string,
      ...(role !== undefined ? { role: role as string } : {}),
      ...(metadataCopy !== undefined ? { metadata: metadataCopy } : {}),
    },
  };
}

function readLinkId(raw: unknown): Checked<string> {
  const id = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).id : undefined;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > LINK_ID_MAX ||
    id.trim() !== id ||
    CONTROL.test(id)
  ) {
    return { ok: false, refusal: refused("invalid", "id must be a runtime link id") };
  }
  return { ok: true, value: id };
}

// lens/domains/comments/capabilities.py RUNTIME_LINK_PROOF_REFUSAL: the delete
// core refuses with exactly this sentence before it writes anything, when the
// reply capabilities of the link cannot be proven (C35/C39).
const COMMENTS_PROOF_REFUSAL =
  "comment store unavailable: reply capabilities cannot be proven, so the runtime link was not removed";

/**
 * The backend's own words when the error is a bridge-carried Error, without
 * the prefixes Electron and the bridge add ("Error invoking remote method
 * '…': ", "Error: ", "<domain>.<verb>: "), or `null` for anything else.
 */
function bridgeRefusalText(error: unknown): string | null {
  if (!(error instanceof Error) || !error.message) return null;
  return error.message
    .replace(/^Error invoking remote method '[^']*':\s*/, "")
    .replace(/^[A-Za-z]*Error:\s*/, "")
    .replace(/^[a-z_]+\.[a-z_]+:\s*/, "");
}

/**
 * The bridge carries errors as messages only, so storage refusals are
 * recognised by their stable text. Anything unrecognised after dispatch is
 * `unknown`: the write may or may not have committed.
 */
function storageRefusal(error: unknown, op: "add" | "remove"): RuntimeLinkRefusal {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("Lens backend bridge is not available")) {
    return refused("unavailable", "The Lens backend is not available.");
  }
  if (message.includes("project runtime link conflict")) {
    return refused("owner_conflict", "This target is already linked by another owner.");
  }
  if (op === "remove" && message.includes("project runtime link not found")) {
    return refused("not_found", "No link with this id belongs to this integration and project.");
  }
  // Definitely not committed: the exact pre-write refusal, nothing else (no
  // substring, no other comments text, no transport failure).
  if (op === "remove" && bridgeRefusalText(error) === COMMENTS_PROOF_REFUSAL) {
    return refused("unavailable", "Comments are unavailable here, so the link was not removed.");
  }
  if (op === "add" && message.includes("project not found")) return retired(false);
  if (
    /invalid runtime link|invalid project id|invalid link_id|link_id cannot be empty|runtime link (source|target_id|metadata)|validation error/.test(
      message,
    )
  ) {
    return refused("invalid", "Projects refused the link request as invalid.");
  }
  return refused("unknown", "The outcome of the link request is unknown.");
}

function boundedReceipt(receipt: ProjectRuntimeLinkReceipt): RuntimeLinkReceipt {
  return Object.freeze({
    id: receipt.id,
    kind: receipt.kind,
    source: receipt.source,
    targetId: receipt.targetId,
    role: receipt.role,
    createdAt: receipt.createdAt,
    updatedAt: receipt.updatedAt,
  });
}

/**
 * Builds the scoped writer for ONE rendered project and ONE owned
 * integration, or nothing when the integration's contribution carries no
 * declared write capability. Owner identity and declared kinds come from the
 * registry entry; the caller of `add`/`remove` cannot supply either.
 */
export function createProjectRuntimeLinkActions({
  owned,
  projectId,
  storage,
  isCurrent,
  refreshDetail,
}: ProjectRuntimeLinkActionsInput): ProjectRuntimeLinkActions | undefined {
  const declared = owned.integration.runtimeLinkWrite?.kinds;
  if (!declared) return undefined;
  const kinds: ReadonlySet<string> = new Set(declared);
  const owner: ProjectRuntimeLinkOwner = Object.freeze({
    provider_id: owned.extension.id,
    integration_id: owned.integration.id,
  });

  async function settle(
    op: "add" | "remove",
    write: () => Promise<ProjectRuntimeLinkReceipt>,
  ): Promise<RuntimeLinkResult> {
    let receipt: RuntimeLinkReceipt;
    try {
      receipt = boundedReceipt(await write());
    } catch (error) {
      const refusal = storageRefusal(error, op);
      if (isCurrent() || refusal.code === "unknown" || refusal.code === "retired") return refusal;
      return retired(false);
    }
    if (!isCurrent()) return retired(true);
    try {
      await refreshDetail(projectId);
    } catch {
      // The write committed; a failed read-back does not change that.
    }
    if (!isCurrent()) return retired(true);
    return Object.freeze({ status: "committed", receipt });
  }

  // Every provider-supplied field is read exactly once and checked FIRST: a
  // getter can run arbitrary code, including retiring this visit. The
  // currency check is the last step, and the storage call follows it in the
  // same synchronous turn (`settle` calls `write` before its first await).
  return Object.freeze({
    async add(input) {
      const checked = readAddInput(input, kinds);
      if (!checked.ok) return checked.refusal;
      if (!isCurrent()) return retired(false);
      return settle("add", () => storage.addScopedRuntimeLink(projectId, owner, checked.value));
    },
    async remove(input) {
      const checked = readLinkId(input);
      if (!checked.ok) return checked.refusal;
      if (!isCurrent()) return retired(false);
      return settle("remove", () =>
        storage.removeScopedRuntimeLink(projectId, owner, checked.value),
      );
    },
  });
}

/**
 * React binding: one writer per (project visit, owned integration). The
 * visit token changes on every project switch; `currentVisit` is the
 * surface's ref to the visit it currently shows, published at commit time.
 */
export function useProjectRuntimeLinkActions({
  owned,
  projectId,
  visit,
  currentVisit,
  isCurrent: isParentCurrent,
  refreshDetail,
}: {
  owned: OwnedProjectIntegration | undefined;
  projectId: string;
  visit: object;
  currentVisit: { readonly current: object | null };
  isCurrent?: () => boolean;
  refreshDetail(projectId: string): Promise<unknown>;
}): ProjectRuntimeLinkActions | undefined {
  const storage = useLensRuntime().projects;
  return useMemo(
    () =>
      owned
        ? createProjectRuntimeLinkActions({
            owned,
            projectId,
            storage,
            isCurrent: () =>
              currentVisit.current === visit &&
              (isParentCurrent ? isParentCurrent() : true),
            refreshDetail,
          })
        : undefined,
    [currentVisit, isParentCurrent, owned, projectId, refreshDetail, storage, visit],
  );
}
