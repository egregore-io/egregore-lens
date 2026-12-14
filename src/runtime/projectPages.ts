// Nerve Center page refusals and read state (iteration 6, T-808): pure helpers
// the runtime and the UI share. The Python side refuses a page operation with
// `[lens:<code> key=value…] message`; projectPageRefusalOf reads it back.

/** Must name exactly the codes of Python's `ProjectPageRefusalCode` literal. */
export const PROJECT_PAGE_REFUSALS = [
  "page_changed",
  "page_missing",
  "unknown_section",
  "unknown_template",
  "empty_title",
  "empty_query",
  "invalid_section",
  "section_exists",
  "destination_refused",
  "not_a_page",
  "bad_field",
] as const;

export type ProjectPageRefusalCode = (typeof PROJECT_PAGE_REFUSALS)[number];

/** A typed refusal of a page operation. `message` is the plain sentence to show. */
export class ProjectPageRefusedError extends Error {
  readonly code: ProjectPageRefusalCode;
  readonly detail: Readonly<Record<string, string>>;

  constructor(code: ProjectPageRefusalCode, message: string, detail: Record<string, string> = {}) {
    super(message);
    this.name = "ProjectPageRefusedError";
    this.code = code;
    this.detail = detail;
  }

  /** For `page_changed`: the SHA-256 of the page on disk now. */
  get currentSha256(): string | null {
    return this.detail.current ?? null;
  }
}

const REFUSAL_RE = /\[lens:([a-z_]+)((?:\s+[a-z_]+=[^\s\]]*)*)\]\s*([\s\S]*)$/;
const REFUSAL_CODES = new Set<string>(PROJECT_PAGE_REFUSALS);

/** The typed refusal inside an error from the backend, or null for any other error. */
export function projectPageRefusalOf(error: unknown): ProjectPageRefusedError | null {
  if (error instanceof ProjectPageRefusedError) return error;
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = REFUSAL_RE.exec(text);
  if (!match || !REFUSAL_CODES.has(match[1]!)) return null;
  const detail: Record<string, string> = {};
  for (const pair of (match[2] ?? "").trim().split(/\s+/)) {
    const at = pair.indexOf("=");
    if (at > 0) detail[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return new ProjectPageRefusedError(match[1] as ProjectPageRefusalCode, match[3]!.trim(), detail);
}

/** Run a backend call, rethrowing a page refusal as ProjectPageRefusedError. */
export async function withProjectPageRefusals<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw projectPageRefusalOf(error) ?? error;
  }
}

/** A page's read state for one reader: "new" (never read), "changed" (read, then
 *  changed) or "read". */
export function projectPageReadState(
  page: Readonly<{ path: string; sha256?: string }>,
  reads: readonly Readonly<{ path: string; read_sha256: string; changed_since_read: boolean }>[],
): "new" | "changed" | "read" {
  const receipt = reads.find((entry) => entry.path === page.path);
  if (!receipt) return "new";
  if (receipt.changed_since_read) return "changed";
  return page.sha256 && page.sha256 !== receipt.read_sha256 ? "changed" : "read";
}
