import type {
  CommentAddressRecipient, CommentAttachment, CommentEntryAddressResult, CommentRecipientIdentity, CommentThread,
} from "../../runtime/types/comments";
import type { Scope } from "./discussion";
import { dispatchPlan, formerDispatches, isTogether, type Destination, type Sent } from "./dispatch";
import { addStoredAttachment, attachmentFields } from "./attachments";
import { describeFile, writeCommentMessages, type CommentMessage, type DescribePlace, type ReplyInstructionConfig } from "../commentMessage";
import { entryMessage, textOf } from "./envelope";
import { prepare } from "./mutations";
import type { prepareRecipientAdd } from "./recipientAdd";
import { LensStoreError, type LensFilter, type LensReadRequest, type LensReadResult, type LensRow,
  type LensStoreTransport, type LensWriteOp } from "./transport";

type Store = Pick<LensStoreTransport, "read" | "batch">;
type Current = { subject: string; revision: number; thread: CommentThread };
type Source = Pick<Parameters<typeof prepareRecipientAdd>[5], "generation" | "projects"> & {
  more?(thread: string): string;
  /** Where the file of a comment is on this computer, for the agent that reads it. */
  fileAt?(id: string, name: string): string | null;
  /** Who writes at this computer or its phone. Nobody else's comment goes out in that name. */
  author?(): Promise<{ id: string; name: string | null }>;
  /** Optional custom reply command and instruction line (from Lens settings). */
  replyInstruction?(): Partial<ReplyInstructionConfig> | null | undefined;
  /** Optional worktree resolver at send time for revision-anchored file comments. */
  worktreeAt?(path: string, branch: string): Promise<string | null>;
  sentVersion?(input: {
    store: Pick<Store, "read">; subject: string; path: string;
    thread: Pick<CommentThread, "id" | "subject_kind" | "subject_key">;
    entry: { id: string; number: number };
  }): Promise<readonly LensWriteOp[]>;
};
type Args = { entry_id: string; recipients: readonly CommentAddressRecipient[] };
type Target = { id: string; recipient: CommentRecipientIdentity; label: string; agent: string | null };
const eq = (col: string, value: string): LensFilter => ({ col, op: "eq", value });
const among = (col: string, value: string[]): LensFilter => ({ col, op: "in", value });
const key = (r: LensRow | CommentRecipientIdentity) => JSON.stringify([r.project_id, r.kind, r.source, r.target_id]);

function check(ok: unknown): asserts ok {
  if (!ok) throw new LensStoreError("invalid_response", "Invalid comment delivery evidence");
}

function fields(raw: unknown, allowed: string[]) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(k => !allowed.includes(k))) {
    throw new LensStoreError("invalid_request", "Invalid comment address fields");
  }
}

function line(raw: unknown, max: number) {
  const value = typeof raw === "string" ? raw.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") : "";
  if (!value || /[\p{Cc}\p{Cs}]/u.test(String(raw)) || Array.from(value).length > max) {
    throw new LensStoreError("invalid_request", "Invalid comment address");
  }
  return value;
}

// Send uses the renderer's resolved identities, including direct agents without a project.
// The stricter membership rules for recipient_add do not apply here.
function normalize(args: Args) {
  fields(args, ["entry_id", "recipients"]);
  if (!Array.isArray(args.recipients) || !args.recipients.length || args.recipients.length > 32) {
    throw new LensStoreError("invalid_request", "Expected 1 to 32 recipients");
  }
  const wanted = new Map<string, Omit<Target, "id">>();
  for (const item of args.recipients) {
    fields(item, ["recipient", "label", "agent_id"]);
    const r = item.recipient;
    fields(r, ["project_id", "kind", "source", "target_id"]);
    const recipient = { project_id: r.project_id === "" ? "" : line(r.project_id, 128), kind: line(r.kind, 128),
      source: line(r.source, 512), target_id: line(r.target_id, 512) };
    const identity = key(recipient);
    if (!wanted.has(identity)) wanted.set(identity, {
      recipient, label: line(item.label, 120), agent: item.agent_id == null ? null : line(item.agent_id, 256),
    });
  }
  return { entry_id: line(args.entry_id, 128), wanted };
}

function reader(store: Pick<Store, "read">, { subject, revision }: Current) {
  let first: LensReadResult | undefined;
  const read: Store["read"] = async request => {
    const page = await store.read(request);
    first ??= page;
    if (page.revision !== revision || page.bootEpoch !== first.bootEpoch) {
      throw new LensStoreError("conflict", "Discussion changed during address lookup");
    }
    return page;
  };
  async function* pages(table: string, filter: LensFilter[], columns: string[], orderBy: LensReadRequest["orderBy"], limit = 256) {
    for (let offset = 0; ; offset += limit) {
      const page = await read({ subject, table, filter, columns, orderBy, limit, offset });
      check(page.rows.length <= limit && (!page.truncated || page.rows.length === limit));
      if (page.rows.length) yield page.rows;
      if (!page.truncated) return;
    }
  }
  return { read, pages };
}

const snapshotColumns = ["id", "entry_id", "project_id", "kind", "source", "target_id", "agent_id", "label"];

async function* snapshots({ pages }: ReturnType<typeof reader>, ids: string[]) {
  for await (const rows of pages("comment_entry_recipients", [among("entry_id", ids)], snapshotColumns, [{ col: "id" }])) {
    for (const row of rows) {
      check(typeof row.id === "string" && row.id && typeof row.entry_id === "string" && ids.includes(row.entry_id)
        && (row.agent_id === null || typeof row.agent_id === "string") && (row.label === null || typeof row.label === "string")
        && ["project_id", "kind", "source", "target_id"].every(k => typeof row[k] === "string"));
    }
    yield rows;
  }
}

async function* receipts({ pages }: ReturnType<typeof reader>, ids: string[]) {
  if (!ids.length) return;
  for await (const rows of pages("comment_entry_receipts", [among("entry_recipient_id", ids)],
    ["entry_recipient_id", "number", "state", "provider_id", "message_id"], [{ col: "entry_recipient_id" }, { col: "number" }])) {
    for (const { entry_recipient_id, number, state, provider_id, message_id } of rows) {
      check(typeof entry_recipient_id === "string" && ids.includes(entry_recipient_id) && typeof number === "number"
        && Number.isSafeInteger(number) && number > 0 && typeof state === "string"
        && ["accepted_by_bus", "delivered", "failed", "not_sent", "unknown"].includes(state));
      if (state === "accepted_by_bus" || state === "delivered") {
        check(typeof provider_id === "string" && provider_id && typeof message_id === "string" && message_id);
      }
      yield { id: entry_recipient_id, number, state };
    }
  }
}

async function currentLinks(source: Source, projects: Set<string>) {
  const links = new Map<string, string | null>();
  if (!projects.size) return links;
  const available = await source.projects.list();
  for (const { id } of available.projects) {
    if (!projects.has(id)) continue;
    const { project, runtime_links } = await source.projects.get(id);
    check(project.id === id);
    for (const link of runtime_links) {
      if (link.project_id !== id || !link.source) continue;
      const identity = key({ ...link, source: link.source });
      links.set(identity, links.has(identity) ? null : link.id);
    }
  }
  return links;
}

type Owner = Scope & { assertCurrent(): Promise<void>; describe?: DescribePlace;
  file?: { bytes: Uint8Array | null }; observation?: { read(maxBytes: number): Promise<Uint8Array | null> } };
type Saved = { id: string; number: number; address: string; body: string; attachments?: CommentAttachment[] };

type Outcome = CommentEntryAddressResult["recipients"][number];
/** A comment for one recipient that has no send under way yet. */
type Fresh = { target: Destination; at: { threadId: string; entryId: string }; part: CommentMessage; put(delivery: Pick<Outcome, "dispatch_key" | "message" | "tried" | "first_tried">): void };
type Plan = ReturnType<typeof dispatchPlan>;

/** One message to each agent, with all of these comments that are for it, in their order. */
function writeFresh(fresh: readonly Fresh[], plan: Plan) {
  const perAgent = new Map<string, Fresh[]>();
  for (const item of fresh) perAgent.set(key(item.target.recipient), [...perAgent.get(key(item.target.recipient)) ?? [], item]);
  for (const items of perAgent.values()) {
    const number = "lens-comment:" + crypto.randomUUID();
    const message = writeCommentMessages(items.map(({ part }) => part));
    items.forEach(({ target, at, put }, index) => put(plan.add(target, at, message, items.length > 1 ? `${number}+${index + 1}` : number)));
  }
}

/** Rows of one table in one operation: a write takes 64 of these at most. Parents come before their children. */
function joined(operations: readonly LensWriteOp[]): LensWriteOp[] {
  const tables = new Map<string, LensRow[]>();
  const others: LensWriteOp[] = [];
  for (const operation of operations) {
    if (operation.op === "insert" && operation.row) tables.set(operation.table, [...tables.get(operation.table) ?? [], operation.row]);
    else others.push(operation);
  }
  return [...[...tables].map(([table, rows]): LensWriteOp => rows.length === 1
    ? { op: "insert", table, row: rows[0]!, expectChanges: { min: 1, max: 1 } }
    : { op: "insert", table, rows, expectChanges: { min: rows.length, max: rows.length } }), ...others];
}

/**
 * Who gets a comment, in the very write that saves it or in a later one: a snapshot of each recipient, one number for
 * each send, and the message that goes out. From then on it is known that it has to be sent, whatever happens next.
 * `saved.fresh`: the comment is written in the same batch, so nothing is stored about it yet.
 */
export async function addressing(...[read, current, saved, recipients, nowMs, owner, source]: Addressing) {
  const plan = dispatchPlan(nowMs / 1000);
  const { operations, recipients: result, fresh } = await collect(plan, false, read, current, saved, recipients, nowMs, owner, source);
  writeFresh(fresh, plan);
  return { operations: [...operations, ...plan.operations()], recipients: result };
}

type Addressing = [read: Store["read"], current: Current, saved: Saved & { fresh?: boolean }, recipients: Args["recipients"],
  nowMs: number, owner: Owner, source: Source];

/** `anew`: a refused one is written again, together with what goes out now. */
async function collect(plan: Plan, anew: boolean, ...[read, current, saved, recipients, nowMs, owner, source]: Addressing) {
  const { thread, subject } = current;
  const { wanted } = normalize({ entry_id: saved.id, recipients });
  const db = reader({ read }, current);
  const existing = new Map<string, LensRow>();
  if (!saved.fresh) for await (const rows of snapshots(db, [saved.id])) for (const row of rows) {
    const identity = key(row);
    if (!wanted.has(identity)) continue;
    check(!existing.has(identity));
    existing.set(identity, row);
  }
  const known = [...existing.values()].map(row => String(row.id));
  const latest = new Map<string, { number: number; state: string }>();
  const latestAccepted = new Map<string, number>();
  for await (const receipt of receipts(db, known)) {
    if (receipt.number > (latest.get(receipt.id)?.number ?? 0)) latest.set(receipt.id, receipt);
    if (receipt.state === "accepted_by_bus" && receipt.number > (latestAccepted.get(receipt.id) ?? 0)) {
      latestAccepted.set(receipt.id, receipt.number);
    }
  }
  const hidden = new Set<string>();
  if (known.length) for await (const rows of db.pages("comment_superseded_snapshots", [among("entry_recipient_id", known)], ["entry_recipient_id"], [{ col: "entry_recipient_id" }])) {
    for (const row of rows) hidden.add(String(row.entry_recipient_id));
  }
  const projects = new Set<string>();
  for (const [identity, { recipient }] of wanted) {
    if (!existing.has(identity) && recipient.project_id) projects.add(recipient.project_id);
  }
  const links = await currentLinks(source, projects);
  const operations: LensWriteOp[] = [];
  if (thread.subject_kind === "file" && source.sentVersion) {
    check(owner.path);
    const versions = await source.sentVersion({
      store: { read: db.read }, subject, path: owner.path,
      thread: { id: thread.id, subject_kind: thread.subject_kind, subject_key: thread.subject_key },
      entry: { id: saved.id, number: saved.number },
    });
    const [version] = versions;
    check(versions.length === 0 || (versions.length === 1 && version.op === "insert" &&
      version.table === "review_sends" && version.row?.thread_id === thread.id &&
      version.row.entry_number === saved.number && version.row.file_id === thread.subject_key));
    operations.push(...versions);
  }
  const targets: Target[] = [];
  for (const [identity, item] of wanted) {
    const row = existing.get(identity);
    if (row) {
      const id = String(row.id);
      targets.push({ ...item, id, label: String(row.label || item.label), agent: row.agent_id as string | null });
      if (hidden.has(id)) operations.push({ op: "delete", table: "comment_superseded_snapshots", expectChanges: { min: 0, max: 1 },
        filter: [eq("entry_recipient_id", id), eq("entry_id", saved.id)] });
    } else {
      const id = crypto.randomUUID().replace(/-/g, "");
      targets.push({ ...item, id });
      operations.push({ op: "insert", table: "comment_entry_recipients", expectChanges: { min: 1, max: 1 },
        row: { id, entry_id: saved.id, ...item.recipient, origin: "thread", thread_recipient_id: "", mention_ordinal: null,
          link_id: links.get(identity) ?? null, label: item.label, agent_id: item.agent, session_id: null,
          admitted_at: nowMs / 1000, admission_version: 2 } });
    }
  }
  const former = await formerDispatches(db, subject, thread.id, saved.id,
    targets.filter(t => existing.has(key(t.recipient))), recipient => wanted.get(key(recipient))!.agent);
  const isRefused = (before: Sent, after: boolean) => before.state === "failed" || after;
  const attachments: CommentAttachment[] = saved.attachments ?? [];
  if (!saved.fresh) {
    for await (const rows of db.pages("comment_entry_attachments", [eq("entry_id", saved.id)],
      ["entry_id", "number", ...attachmentFields], [{ col: "number" }])) {
      for (const row of rows) {
        check(row.entry_id === saved.id);
        addStoredAttachment(attachments, row);
      }
    }
  }
  let part: CommentMessage | undefined;
  const fresh: Fresh[] = [];
  const result: CommentEntryAddressResult["recipients"] = [];
  for (const target of targets) {
    const { id, recipient, label, agent } = target;
    const before = former.get(id);
    const latestReceipt = latest.get(id);
    const latestState = latestReceipt?.state ?? null;
    const acceptedNumber = latestAccepted.get(id) ?? 0;
    const alreadyDelivered = latestState === "delivered";
    const postAcceptanceFailure =
      !alreadyDelivered &&
      before?.state === "accepted_by_bus" &&
      acceptedNumber > 0 &&
      (latestReceipt?.number ?? 0) > acceptedNumber &&
      (latestState === "failed" || latestState === "unknown");
    const again = Boolean(before && !alreadyDelivered && isRefused(before, postAcceptanceFailure));
    // What went out with others does not go out again with them: each is written anew.
    const writes = !before || (again && (anew || isTogether(before.dispatch_key)));
    const delivery = !before || writes ? {} : again ? plan.retry(id, before)
      : { dispatch_key: before.dispatch_key, message: before.message, tried: before.tried, first_tried: before.first_tried };
    const outcome = { snapshot_id: id, recipient, label, agent_id: agent,
      delivery_state: alreadyDelivered ? "delivered"
        : before?.state === "accepted_by_bus" && !postAcceptanceFailure ? before.state : latestState, ...delivery } as Outcome;
    result.push(outcome);
    if (!writes) continue;
    part ??= await entryMessage(db, current, { ...saved, attachments: attachments.map(file => ({ ...file, name: source.fileAt?.(file.attachment_id, file.name) ?? file.name })) }, {
      author: (await source.author?.())?.name ?? "The person at this computer", describe: owner.describe ?? describeFile, text: textOf(owner), more: source.more,
      ...(source.replyInstruction ? { replyInstruction: source.replyInstruction() } : {}),
      ...(source.worktreeAt ? { worktreeAt: source.worktreeAt } : {}) });
    fresh.push({ target, at: { threadId: thread.id, entryId: saved.id }, part, put: sent => { Object.assign(outcome, sent); } });
  }
  return { operations, recipients: result, fresh };
}

type One = { current: Current; owner: Owner; args: Args };

/** Puts down in one write to whom these comments go, and one message per agent for all of them that are new to it. */
export async function prepareAddressed(store: Store, sends: readonly One[], intent: { mutationId: string; nowMs: number },
  source: Source): Promise<() => Promise<CommentEntryAddressResult[]>> {
  const generation = source.generation();
  function checkGeneration() {
    if (generation === null || generation !== source.generation()) throw new LensStoreError("conflict", "Source changed");
  }
  const [first] = sends;
  if (!first || sends.some(({ current }) => current.subject !== first.current.subject || current.revision !== first.current.revision)
    || new Set(sends.map(({ args }) => args.entry_id)).size !== sends.length) {
    throw new LensStoreError("invalid_request", "Only comments of one place go out together");
  }
  const { subject } = first.current;
  const plan = dispatchPlan(intent.nowMs / 1000);
  const operations: LensWriteOp[] = [];
  const results: CommentEntryAddressResult[] = [];
  const fresh: Fresh[] = [];
  for (const { current, owner, args } of sends) {
    const { thread } = current;
    if (owner.subject !== subject || owner.kind !== thread.subject_kind || owner.key !== thread.subject_key
      || owner.projectId !== thread.project_id || owner.subjectRef !== thread.subject_ref) {
      throw new LensStoreError("conflict", "Discussion subject or project changed");
    }
    if (thread.state !== "open") throw new Error("comment thread is closed: " + thread.id);
    const { entry_id } = normalize(args);
    checkGeneration();
    const db = reader(store, current);
    const page = await db.read({ subject, table: "comment_entries", limit: 1,
      filter: [eq("id", entry_id), eq("thread_id", thread.id)] });
    check(!page.truncated && page.rows.length <= 1);
    const [entry] = page.rows;
    if (!entry) throw new LensStoreError("not_found", "comment not found: " + entry_id);
    check(entry.id === entry_id && entry.thread_id === thread.id && typeof entry.number === "number"
      && Number.isSafeInteger(entry.number) && entry.number > 0 && typeof entry.body === "string" && typeof entry.address === "string");
    if (entry.source !== "local_user" || (entry.kind !== "note" && entry.kind !== "ask")) {
      throw new Error("only local note and ask comments are sent");
    }
    // "user" is the person at this computer from before Nexus said who that is.
    if (source.author && entry.author_id !== "user" && entry.author_id !== (await source.author()).id) {
      throw new LensStoreError("not_the_author", "This comment does not match your Nexus account. It was not sent.");
    }
    const found = await collect(plan, sends.length > 1, db.read, current,
      { id: entry_id, address: entry.address, number: entry.number, body: entry.body }, args.recipients, intent.nowMs, owner, source);
    operations.push(...found.operations);
    fresh.push(...found.fresh);
    results.push({ entry_id, entry_ref: thread.ref + "#" + entry.number, recipients: found.recipients });
  }
  writeFresh(fresh, plan);
  const all = [...(sends.length > 1 ? joined(operations) : operations), ...plan.operations()];
  checkGeneration();
  const commit = all.length ? prepare(store, first.current, intent, "comments.entry_address", all, results) : async () => results;
  return async () => {
    checkGeneration();
    for (const { owner } of sends) await owner.assertCurrent();
    checkGeneration();
    return commit();
  };
}

export async function prepareAddress(store: Store, current: Current, args: Args, intent: { mutationId: string; nowMs: number },
  owner: Owner, source: Source): Promise<() => Promise<CommentEntryAddressResult>> {
  const commit = await prepareAddressed(store, [{ current, owner, args }], intent, source);
  return async () => (await commit())[0]!;
}
