import { adoptFile } from "../../files/identity";
import type { CommentRecipientIdentity, CommentThread, CommentThreadRecipient } from "../../runtime/types/comments";
import type { ProjectRuntimeLink } from "../../runtime/types/projects";
import { fileRecipientProject, type FileOwnerSource } from "../fileOwner";
import type { Scope } from "./discussion";
import { validateRecipient } from "./metadata";
import { prepare } from "./mutations";
import { LensStoreError, type LensStoreTransport, type LensWriteOp } from "./transport";

type Link = Pick<ProjectRuntimeLink, "id" | "project_id" | "kind" | "source" | "target_id">;
type Projects = FileOwnerSource["projects"];
type Source = Omit<FileOwnerSource, "projects"> & {
  projects: Pick<Projects, "list"> & {
    get(id: string): Promise<Awaited<ReturnType<Projects["get"]>> & { runtime_links: readonly Link[] }>;
  };
};
type Store = Pick<LensStoreTransport, "read" | "batch">;
type Current = {
  subject: string;
  revision: number;
  thread: Pick<CommentThread, "id" | "subject_kind" | "subject_key" | "project_id">;
};
type Chosen = { link_id: string; recipient: CommentRecipientIdentity };
type Args = {
  thread_id: string;
  recipient: CommentRecipientIdentity;
  expected_membership?: { active?: readonly string[]; removed?: readonly string[] | null } | null;
  expected_links?: readonly Chosen[] | null;
};

function same(a: CommentRecipientIdentity | Link, b: CommentRecipientIdentity) {
  return a.project_id === b.project_id && a.source === b.source && a.kind === b.kind && a.target_id === b.target_id;
}

function valid(ok: unknown): asserts ok {
  if (!ok) throw new LensStoreError("invalid_request", "Invalid recipient registration");
}

function ids(values: readonly string[], max: number) {
  valid(Array.isArray(values) && values.length <= max && values.every(v => typeof v === "string"));
  return new Set(values);
}

function proofs(args: Args) {
  const membership = args.expected_membership;
  if (membership != null) valid(typeof membership === "object" && !Array.isArray(membership)
    && Object.keys(membership).every(k => k === "active" || k === "removed"));
  const links = args.expected_links;
  if (links != null) valid(Array.isArray(links) && links.length <= 32);
  return {
    active: membership == null ? null : ids(membership.active === undefined ? [] : membership.active, 256),
    removed: membership?.removed == null ? null : ids(membership.removed, 1024),
    links: links?.map(item => {
      valid(item && Object.keys(item).every(k => k === "link_id" || k === "recipient")
        && typeof item.link_id === "string" && item.link_id && Array.from(item.link_id).length <= 256);
      return { link_id: item.link_id, recipient: validateRecipient(item.recipient) };
    }),
  };
}

async function checkLinks(source: Source, project: string, links: Chosen[] | undefined, recipient: CommentRecipientIdentity) {
  if (!links) return;
  const { project: current, runtime_links } = await source.projects.get(project);
  if (current.id !== project || !links.some(item => same(item.recipient, recipient)) || links.some(item => {
    const matches = runtime_links.filter(link => same(link, item.recipient));
    return item.recipient.project_id !== project || matches.length !== 1 || matches[0].id !== item.link_id;
  })) throw new LensStoreError("comment_link_changed", "comment_link_changed: choose current project links");
}

async function membership(store: Store, current: Current, expected: ReturnType<typeof proofs>) {
  const thread_id = current.thread.id;
  const page = await store.read({ subject: current.subject, table: "comment_thread_recipients", limit: 256,
    filter: [{ col: "thread_id", op: "eq", value: thread_id }, { col: "project_id", op: "ne", value: "" }] });
  if (page.revision !== current.revision) throw new LensStoreError("conflict", "Discussion changed during read");
  const active: CommentThreadRecipient[] = [];
  const removed = new Set<string>();
  const seen = new Set<string>();
  const malformed = new LensStoreError("invalid_response", "Invalid recipient snapshot");
  if (page.truncated || page.rows.length > 256) throw malformed;
  for (const row of page.rows) {
    const { id, added_at, removed_at, project_id, kind, source, target_id } = row;
    if (row.thread_id !== thread_id || typeof id !== "string" || !id || seen.has(id)
      || typeof added_at !== "number" || !Number.isFinite(added_at)
      || (removed_at !== null && !Number.isFinite(removed_at))) throw malformed;
    seen.add(id);
    const recipient = validateRecipient({ project_id, kind, source, target_id });
    if (removed_at !== null) removed.add(id);
    else {
      if (active.some(item => same(item.recipient, recipient))) throw malformed;
      active.push({ id, thread_id, recipient, added_at: Math.trunc(added_at * 1000), removed_at: null });
    }
  }
  if ((expected.active && (expected.active.size !== active.length || active.some(item => !expected.active!.has(item.id))))
    || (expected.removed && (expected.removed.size !== removed.size || [...removed].some(id => !expected.removed!.has(id))))) {
    throw new LensStoreError("comment_membership_changed", "comment_membership_changed: refresh thread recipients");
  }
  return { active, total: seen.size };
}

export async function prepareRecipientAdd(store: Store, current: Current, args: Args,
  intent: { mutationId: string; nowMs: number }, owner: Scope & { assertCurrent(): Promise<void> }, source: Source) {
  const { thread, subject, revision } = current;
  const { id: thread_id, project_id, subject_kind, subject_key } = thread;
  valid(thread_id && args.thread_id === thread_id
    && Object.keys(args).every(k => ["thread_id", "recipient", "expected_membership", "expected_links"].includes(k)));
  if (owner.subject !== subject || owner.kind !== subject_kind || owner.key !== subject_key || owner.projectId !== project_id) {
    throw new LensStoreError("conflict", "Discussion subject or project changed");
  }
  const generation = source.generation();
  function checkGeneration() {
    if (generation === null || source.generation() !== generation) throw new LensStoreError("conflict", "Source changed");
  }
  checkGeneration();
  const recipient = validateRecipient(args.recipient);
  const expected = proofs(args);
  const snapshot = { subject, revision, thread: { ...thread } };
  const { active, total } = await membership(store, snapshot, expected);
  const links = () => checkLinks(source, project_id ?? recipient.project_id, expected.links, recipient);
  await links();
  const adoption = (subject_kind === "file" || subject_kind === "file_range" || subject_kind === "file_mark") && project_id === null
    ? await fileRecipientProject(source, owner.path ?? "", recipient.project_id) : null;
  checkGeneration();
  const operations: LensWriteOp[] = [];
  if (adoption?.projectId) {
    operations.push(...await adoptFile(store, subject_key, adoption.path, adoption.projectId));
  }
  let result = active.find(item => same(item.recipient, recipient));
  if (!result) {
    if (active.length >= 32) throw new Error("a comment thread has at most 32 recipients");
    if (total >= 256) throw new Error("a comment thread keeps at most 256 recipient records");
    result = { id: crypto.randomUUID().replace(/-/g, ""), thread_id, recipient, added_at: intent.nowMs, removed_at: null };
    operations.push({ op: "insert", table: "comment_thread_recipients", expectChanges: { min: 1, max: 1 },
      row: { id: result.id, thread_id, ...recipient, added_at: intent.nowMs / 1000, removed_at: null } });
  }
  const commit = prepare(store, snapshot, intent, "comments.recipient_add", operations, result);
  return async () => {
    checkGeneration();
    await owner.assertCurrent();
    await adoption?.assertCurrent();
    if (!operations.length) await membership(store, snapshot, expected);
    // Projects still lives outside the thread store. Recheck the chosen links at dispatch.
    await links();
    checkGeneration();
    return operations.length ? commit() : result;
  };
}
