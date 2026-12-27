import { childAddress, parseEntryAddress } from "../entryAddress";
import { LensStoreError, type LensFilter, type LensStoreTransport } from "./transport";

type Snapshot = {
  subject: string;
  revision: number;
  thread: { id: string; ref: string };
};

// The caller inserts under this same expectedRevision. A concurrent writer
// must re-read the snapshot before it can claim another sibling.
export async function nextEntryAddress(store: Pick<LensStoreTransport, "read">,
  { subject, revision, thread }: Snapshot, parentAddress?: string, planned = 0) {
  const parent = parseEntryAddress(parentAddress === undefined ? thread.ref : parentAddress);
  if (parent.subjectRef || parent.threadRef !== thread.ref || !Number.isSafeInteger(planned) || planned < 0) {
    throw new LensStoreError("invalid_params", "Invalid parent address");
  }
  async function last(filter: LensFilter[]) {
    const page = await store.read({
      subject, table: "comment_entries", columns: ["address"], limit: 1,
      filter: [{ col: "thread_id", op: "eq", value: thread.id }, ...filter],
      orderBy: [{ col: "address", dir: "desc" }],
    });
    if (page.revision !== revision) throw new LensStoreError("stale_revision", "Discussion changed");
    if (page.rows.length > 1 || (page.truncated && !page.rows.length) ||
        (page.rows.length && typeof page.rows[0].address !== "string")) {
      throw new LensStoreError("invalid_response", "Invalid entry address");
    }
    return page.rows[0]?.address as string | undefined;
  }
  if (parent.parts.length && await last([{ col: "address", op: "eq", value: parent.address }]) !== parent.address) {
    throw new LensStoreError("not_found", "The message being answered does not exist");
  }
  const prefix = parent.address + ":";
  const latest = await last([{ col: "address", op: "like", value: prefix + "%" }]);
  if (latest === undefined) return childAddress(parent.address, planned + 1);
  if (!latest.startsWith(prefix)) throw new LensStoreError("invalid_response", "Unexpected discussion branch");
  // The last descendant may be several levels deeper than the last child.
  const ordinal = parseEntryAddress(latest).parts[parent.parts.length];
  return childAddress(parent.address, ordinal + planned + 1);
}
