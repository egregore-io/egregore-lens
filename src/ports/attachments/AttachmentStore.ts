/** What a message or a comment keeps of a file: a link, never where it is or how far its upload is. */
export type AttachmentRef = Readonly<{ id: string; name: string; type: string; size: number }>;

export type AttachmentState =
  | Readonly<{ status: "waiting" }>
  /** `progress` from 0 to 1. */
  | Readonly<{ status: "uploading"; progress: number }>
  | Readonly<{ status: "ready" }>
  /** `retry`: it can be tried again from here. */
  | Readonly<{ status: "failed"; reason?: string; retry: boolean }>
  | Readonly<{ status: "missing" }>;

/**
 * Files on their way to where others can get at them. It works on its own: what holds a link
 * can be sent, closed or thrown away without waiting for it.
 */
export type AttachmentStore = {
  readonly limits: Readonly<{ count: number; bytes: number }>;
  /** Answers at once. The upload goes on by itself. */
  add(file: File): AttachmentRef;
  /** The same object until it changes; null while nothing is known about the link yet. */
  state(id: string): AttachmentState | null;
  subscribe(id: string, listener: () => void): () => void;
  retry(id: string): void;
  /** The link was taken out before it was sent. */
  remove(id: string): void;
  /** A picture's pixels as a data address, or null. May answer before the upload is done. */
  picture(id: string, size: "small" | "full"): Promise<string | null>;
  /** Where the file is on this computer, or null. */
  locate(id: string): Promise<string | null>;
};
