import type { CommentFileOwner, CommentFileOwnerResult } from "../runtime/types/comments";
import { fileThreadOwner, type FileOwnerSource } from "../threads/fileOwner";
import { validateRecipient } from "../threads/storage/metadata";
import { LensStoreError, type LensRow, type LensStoreTransport } from "../threads/storage/transport";
import { discussionFile, fileIdentities } from "./identity";
import { locationKey } from "./location";

type Host = FileOwnerSource & {
  isPage(path: string): boolean;
  read(path: string, maxBytes: number): Promise<Uint8Array | null>;
};
type Endpoint = NonNullable<CommentFileOwner["direct"]>;

function valid(ok: unknown): asserts ok {
  if (!ok) throw new LensStoreError("invalid_request", "Invalid file owner");
}

function line(value: unknown, max: number) {
  valid(typeof value === "string" && value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value) && Array.from(value).length <= max);
  return value.trim();
}

function endpoint(input: Endpoint): Endpoint {
  valid(input && Object.keys(input).every(key => ["provider_id", "gateway_url", "agent_id", "node"].includes(key)));
  const provider_id = line(input.provider_id, 53);
  const gateway_url = line(input.gateway_url, 512);
  const agent_id = line(input.agent_id, 256);
  const node = input.node === null ? null : line(input.node, 64).toLowerCase();
  const token = /^[a-z0-9][a-z0-9._-]*$/;
  valid(token.test(provider_id) && (node === null || token.test(node)));
  valid(/^https?:\/\/[^/]/i.test(gateway_url) && !/[?#\\\s]/.test(gateway_url));
  const url = new URL(gateway_url);
  valid(url.hostname && !url.username && !url.password && url.port !== "0");
  line(JSON.stringify([agent_id, node]), 256);
  return { provider_id, gateway_url, agent_id, node };
}

function normalize(input: CommentFileOwner): CommentFileOwner {
  valid(input && Object.keys(input).every(key => ["kind", "id", "label", "recipient", "direct"].includes(key)));
  const { kind } = input;
  valid(kind === "agent" || kind === "human");
  const id = line(line(input.id, 128).replace(/^@/, ""), 128);
  const label = line(input.label, 120);
  valid((kind === "agent" || (input.direct == null && input.recipient == null))
    && (input.direct == null || input.recipient == null));
  const recipient = input.recipient == null ? null : validateRecipient(input.recipient);
  if (recipient) line(recipient.target_id, 256);
  return { kind, id, label, recipient, direct: input.direct == null ? null : endpoint(input.direct) };
}

function decode(row: LensRow): CommentFileOwner | null {
  const { owner_kind: kind, project_id, recipient_kind, recipient_source: source, recipient_target_id: target } = row;
  if (kind === "none") return null;
  valid(kind === "agent" || kind === "human");
  const owner = { kind, id: line(row.owner_id, 128), label: line(row.owner_label, 120) } as const;
  if (project_id !== null) {
    return normalize({ ...owner, recipient: validateRecipient({ project_id, kind: recipient_kind, source, target_id: target }) });
  }
  if (recipient_kind === null && source === null && target === null) return normalize(owner);
  const pair = JSON.parse(line(target, 256));
  valid(Array.isArray(pair) && pair.length === 2);
  const direct = endpoint({ provider_id: line(recipient_kind, 53), gateway_url: line(source, 512), agent_id: pair[0], node: pair[1] });
  valid(JSON.stringify([direct.agent_id, direct.node]) === target);
  return normalize({ ...owner, direct });
}

const named = (raw: string) => raw.trim().replace(/^["']+|["']+$/g, "").trim().replace(/^@/, "").trim();

function byName(name: string): CommentFileOwner {
  if (name.toLowerCase() === "operator") return { kind: "human", id: "operator", label: "Operator", recipient: null };
  return { kind: "agent", id: name, label: name, recipient: null };
}

const usable = (name: string) => !!name && Array.from(name).length <= 120 && !/\p{Cc}/u.test(name);

/** The folder of a mock-up can say whose it is. A link there says nothing. */
async function mockupOwner(host: Host, path: string): Promise<CommentFileOwner | null> {
  const note = path.replace(/[^\\/]*$/, "") + ".mockup-owner";
  if (locationKey(await host.realpath(note).catch(() => path)) !== locationKey(note)) return null;
  const bytes = await host.read(note, 4096 + 1).catch(() => null);
  if (!bytes || bytes.length > 4096) return null;
  const name = new TextDecoder().decode(bytes).split(/\r?\n/).map(named).find(Boolean);
  return name && usable(name) ? byName(name) : null;
}

// Only a real project page can provide an implicit owner. A cleared record always wins.
async function pageAuthor(host: Host, path: string): Promise<CommentFileOwner | null> {
  if (!host.isPage(path)) return null;
  const bytes = await host.read(path, 16 * 1024);
  if (!bytes) return null;
  const [first, ...lines] = new TextDecoder().decode(bytes).split(/\r?\n/);
  if (first.trim() !== "---") return null;
  for (const row of lines) {
    if (row.trim() === "---") break;
    const author = named(/^author\s*:(.*)$/i.exec(row)?.[1] ?? "");
    if (!author) continue;
    return usable(author) ? byName(author) : null;
  }
  return null;
}

export function fileOwnership(store: LensStoreTransport, host: Host) {
  const visit = host.generation();
  const check = (ok = true) => {
    if (!ok || visit === null || visit !== host.generation()) throw new LensStoreError("conflict", "File or visit changed");
  };
  function snapshot() {
    let epoch: string | undefined;
    const db: Pick<LensStoreTransport, "read" | "batch"> = {
      async read(request) {
        check();
        const page = await store.read(request);
        check();
        epoch ??= page.bootEpoch;
        if (page.bootEpoch !== epoch) throw new LensStoreError("wrong_boot", "Lens store restarted");
        return page;
      },
      batch: request => store.batch(request),
    };
    return { db, identities: fileIdentities(db), read: (id: string) => db.read({
      subject: "file:" + id, table: "file_owners", filter: [{ col: "file_id", op: "eq", value: id }], limit: 1,
    }) };
  }

  return {
    async getFileOwner(path: string): Promise<CommentFileOwnerResult> {
      check();
      const location = await fileThreadOwner(host, path);
      const { identities, read } = snapshot();
      const ref = await identities.lookup(location);
      const page = ref && await read(ref.fileId);
      const row = page?.rows[0];
      if (page && (page.truncated || page.rows.length > 1 || (row && row.file_id !== ref?.fileId))) throw new LensStoreError("invalid_response", "Invalid file owner");
      let owner: CommentFileOwner | null;
      let source: CommentFileOwnerResult["source"] = "record";
      if (row) {
        try { owner = decode(row); }
        catch { throw new LensStoreError("invalid_response", "Invalid stored file owner"); }
      } else {
        owner = location.projectId ? await pageAuthor(host, location.path) : null;
        source = owner ? "page_author" : "mockup_owner";
        owner ??= await mockupOwner(host, location.path);
      }
      check((await identities.lookup(location))?.fileId === ref?.fileId);
      await location.assertCurrent();
      return { path, storage_kind: "record", owner, project_id: location.projectId, last_writer: null,
        source: owner ? source : "none", explicitly_cleared: !!row && !owner };
    },
    /** The owners that somebody set or cleared (null), by the path as it was given. The other pages are left out. */
    async setOwners(pages: readonly { path: string; project_id: string }[]) {
      check();
      const at = new Map<string, { path: string; project_id: string }>();
      for (const page of pages) at.set(locationKey(await host.realpath(page.path).catch(() => page.path)), page);
      const { db } = snapshot();
      const found = new Map<string, string | null>();
      const keys = [...at.keys()];
      for (let start = 0; start < keys.length; start += 128) {
        const chunk = keys.slice(start, start + 128);
        const files = await db.read({ subject: "files", table: "file_identities", columns: ["file_id", "location", "project_id"],
          filter: [{ col: "location", op: "in", value: chunk }], limit: 2000 });
        const ids = new Map<string, string>();
        for (const [location, { path, project_id }] of at) {
          // As for one file: its project's own record first, else one without a project.
          const here = files.rows.filter(row => row.location === location);
          const row = here.find(row => row.project_id === project_id) ?? here.find(row => row.project_id === null);
          if (row) ids.set(String(row.file_id), path);
        }
        if (!ids.size) continue;
        const owners = await db.read({ subject: "files", table: "file_owners", filter: [{ col: "file_id", op: "in", value: [...ids.keys()] }], limit: 256 });
        for (const row of owners.rows) found.set(ids.get(String(row.file_id))!, decode(row)?.label ?? null);
      }
      return found;
    },
    async setFileOwner(path: string, input: CommentFileOwner | null): Promise<CommentFileOwnerResult> {
      check();
      let owner: CommentFileOwner | null;
      try { owner = input === null ? null : normalize(input); }
      catch { throw new LensStoreError("invalid_request", "Invalid file owner"); }
      const location = await fileThreadOwner(host, path);
      const recipient = owner?.recipient;
      const direct = owner?.direct;
      if ((direct && location.projectId) || (recipient && recipient.project_id !== location.projectId)) {
        throw new LensStoreError("forbidden", "Owner does not match this file's project");
      }
      const { db, read } = snapshot();
      const { ref, operations } = await discussionFile(db, location);
      const { revision, bootEpoch } = await read(ref.fileId);
      await location.assertCurrent();
      check();
      const committed = await store.batch({
        subject: "file:" + ref.fileId, expectedRevision: revision, mutationId: crypto.randomUUID(),
        operation: "comments.file_owner_set", visibility: "shared",
        operations: [...operations, { op: "upsert", table: "file_owners", conflictColumns: ["file_id"],
          expectChanges: { min: 1, max: 1 }, row: {
            file_id: ref.fileId, owner_kind: owner?.kind ?? "none", owner_id: owner?.id ?? "", owner_label: owner?.label ?? "",
            project_id: recipient?.project_id ?? null, recipient_kind: recipient?.kind ?? direct?.provider_id ?? null,
            recipient_source: recipient?.source ?? direct?.gateway_url ?? null,
            recipient_target_id: direct ? JSON.stringify([direct.agent_id, direct.node]) : recipient?.target_id ?? null,
            updated_at: Date.now() / 1000,
          } }],
      });
      check();
      if (committed.bootEpoch !== bootEpoch) throw new LensStoreError("wrong_boot", "Lens store restarted");
      return { path, storage_kind: "record", owner, project_id: location.projectId, last_writer: null,
        source: owner ? "record" : "none", explicitly_cleared: owner === null };
    },
  };
}
