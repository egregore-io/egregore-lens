import type { ThreadAuthority } from "../threads/commands";

/** A version whose stored bytes cannot be shown. The words are for the person. */
export class StoredVersionError extends Error {
  constructor(readonly reason: "missing" | "damaged") {
    super(reason === "missing"
      ? "The saved copy of this version is missing on this computer. The notes on it are still here."
      : "The saved copy of this version is damaged and is not shown. The notes on it are still here.");
    this.name = "StoredVersionError";
  }
}

/** The bytes of versions: files that never change, each named by its SHA-256. */
export type VersionFiles = {
  /** Returns only once the bytes are written and flushed. The same bytes again are the same file. */
  publish(bytes: Uint8Array): Promise<string>;
  /** Checks size and hash on every read. Throws StoredVersionError, never gives other bytes. */
  read(sha256: string, byteSize: number): Promise<Uint8Array>;
  /** The same check, for an agent on this computer that reads the unchanging file itself. */
  path(sha256: string, byteSize: number): Promise<string>;
};

/** What the commands need from the computer that holds the files. No window, no DOM. */
export type ReviewHost = {
  /** Who owns a file. The same source as for the discussions. */
  source: ThreadAuthority["source"];
  disk: {
    /** Changes whenever the file may have. Null when there is no such file now. */
    stamp(path: string): Promise<string | null>;
    /** Refuses links, folders, a larger file, and one that changed while it was read. */
    read(path: string, mostBytes: number): Promise<{ bytes: Uint8Array; stamp: string }>;
  };
  versions: VersionFiles;
  /** The copy of a review beside its file, `<file>.review.json`. */
  exports: {
    /** Asks `stillThere` right before it writes; a file that left its place gets no copy there.
     *  Writes only over what was written here before. Says in words why it could not; never throws. */
    write(fileId: string, path: string, text: string, stillThere: () => Promise<boolean>): Promise<string | null>;
    /** Whether this review was ever written out from here. */
    known(fileId: string): Promise<boolean>;
    /** The hash of a copy of the same form that was not written from here, from before; or null. */
    former(fileId: string, path: string): Promise<string | null>;
    /** Puts this copy in the place of exactly that one. Only when the person asked for it. */
    replace(fileId: string, path: string, text: string, former: string, stillThere: () => Promise<boolean>): Promise<string | null>;
  };
};
