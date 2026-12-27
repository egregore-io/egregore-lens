// What was said before in a discussion, as a text file, for an agent on a computer
// that has no command to ask for it. A copy for reading: Lens never reads it back.
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { CommentEntry, CommentThread } from "@/runtime/types/comments";
import { parseEntryAddress } from "@/threads/entryAddress";
import type { PlaceNow } from "@/threads/commentMessage";
import { placeNow, textOf } from "@/threads/storage/envelope";
import { entriesSnapshot } from "@/threads/storage/entries";
import { LensStoreError } from "@/threads/storage/transport";
import type { DiscussionVisit } from "./sharedDiscussionsHost";

const FILE = /^(TH-[1-9]\d*)\.txt$/;
const indented = (text: string) => text.split(/\r\n|[\r\n]/).map(line => "  " + line).join("\n");
const minute = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC";

function heading(thread: CommentThread, place: PlaceNow | null) {
  const name = (thread.subject_ref ? thread.subject_ref + "/" : "") + thread.ref;
  const lines = ["Earlier messages in " + name + (thread.title ? ": " + thread.title : "")];
  const { subject } = thread;
  if (subject.kind === "element") lines.push("On: " + String(subject.title), "Link: " + String(subject.link));
  if (place) {
    const { path, lines: at, page, section, marked, note } = place;
    lines.push("File: " + path + (at ? ":" + at.start + "-" + at.end : page ? ", page " + page : ""));
    if (section?.length) lines.push("Section: " + section.join(" > "));
    if (marked) lines.push("Marked text:", indented(marked));
    if (note) lines.push(note);
  }
  return lines.join("\n");
}

function said({ author, created_at, address, body, attachments }: CommentEntry) {
  return [`${author.label}, ${minute(created_at)} (${address})`, indented(body),
    ...(attachments?.length ? ["  Attached: " + attachments.map(({ name }) => name).join(", ")] : [])].join("\n");
}

export function discussionHistory(folder: string, visit: () => DiscussionVisit | null, warn: (event: string) => void) {
  /** Replaced in one step: an agent that is reading never sees half a file. */
  async function replace(file: string, text: string) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const draft = join(folder, ".new-" + randomUUID());
    try {
      const out = await open(draft, "wx", 0o600);
      try {
        await out.writeFile(text);
      } finally {
        await out.close();
      }
      for (let again = 5; ; again--) {
        try {
          return await rename(draft, file);
        } catch (error) {
          // Windows refuses for as long as somebody reads the former one.
          if (!again || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          await new Promise(resolve => { setTimeout(resolve, 100); });
        }
      }
    } catch (error) {
      await unlink(draft).catch(() => {});
      throw error;
    }
  }

  const fileOf = (ref: string) => join(folder, parseEntryAddress(ref).threadRef + ".txt");
  async function write(ref: string) {
    const now = visit();
    if (!now) throw new LensStoreError("unavailable", "Nexus did not answer");
    const { thread, owner } = await now.lookup({ ref });
    const entries: CommentEntry[] = [];
    let revision = 0;
    for (let next: number | null | undefined = undefined; next !== null;) {
      const read: Awaited<ReturnType<typeof entriesSnapshot>> = await entriesSnapshot(now.store, owner.subject, thread, { ...(next && { before: next }), limit: 200 });
      entries.unshift(...read.page.entries);
      revision = read.revision;
      next = read.page.before;
    }
    const place = owner.path ? await placeNow(now.store, { subject: owner.subject, revision, thread }, textOf(owner)).catch(() => ({ path: owner.path! })) : null;
    await replace(fileOf(thread.ref), [heading(thread, place), ...entries.map(said)].join("\n\n") + "\n");
  }

  return {
    /** Where the discussion with this name is written out. */
    file: fileOf,
    /** Writes it out as it is now. The message to an agent goes out all the same when that fails. Never throws. */
    async renew(ref: string): Promise<void> {
      try { await write(ref); } catch { warn("threads.history.file_failed"); }
    },
    /** The files of discussions that are there no more, and drafts that a crash left. */
    async tidy() {
      const now = visit();
      const names = await readdir(folder).catch(() => [] as string[]);
      for (const name of names) {
        const ref = FILE.exec(name)?.[1];
        if (!ref && !name.startsWith(".new-")) continue;
        const gone = !ref || !now ? !ref : await now.lookup({ ref }).then(() => false,
          error => error instanceof LensStoreError && error.kind === "not_found");
        if (gone) await unlink(join(folder, name)).catch(() => {});
      }
    },
  };
}
