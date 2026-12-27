import { absolutePath } from "../files/location";
import { fileId } from "../files/identity";
/** C39 shared Threads subject validation. Files owns identity and location.
 * File references are validated as strings only. Resolving them belongs to the owner.
 */
import type {
  CommentElementSubject, CommentFileBlock, CommentFileRange, CommentFileRangeSubject, CommentFileRevision, CommentFileSubject, CommentSubject,
} from "../runtime/types/comments";

export type Subject = Readonly<{
  kind: CommentSubject["kind"];
  version: 1;
  key: string;
  value: CommentSubject;
  projectId: string | null;
  taskId: string | null;
  decisionId: string | null;
}>;

const SUBJECT_MAX_BYTES = 16 * 1024;
const ELEMENT_KEY_MAX_BYTES = 1000;
const blocks: readonly CommentFileBlock[] = [
  "paragraph", "heading", "list", "list_item", "table", "code", "image", "blockquote",
  "html", "rule", "math", "block", "component", "file",
];
type Fields = Record<string, unknown>;

function object(raw: unknown, label: string): asserts raw is Fields {
  if (!raw || typeof raw !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) {
    throw new Error(label + " must be an object");
  }
}

function fields(raw: Fields, required: string[], optional: string[], label: string) {
  const keys = Object.keys(raw);
  const missing = required.filter(key => !keys.includes(key));
  if (missing.length) throw new Error(label + " subject is missing " + missing.sort().join(", "));
  const unknown = keys.filter(key => !required.includes(key) && !optional.includes(key));
  if (unknown.length) throw new Error(label + " subject has unknown fields: " + unknown.sort().join(", "));
}

// Python str.strip includes the four ASCII separators and excludes the byte order mark.
function strip(value: string): string {
  return value.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, "");
}

function text(value: unknown, label: string, multiline = false): string {
  if (typeof value !== "string") throw new Error(label + " must be text");
  if (/\p{Cs}/u.test(value)) throw new Error(label + " is not valid text");
  if (/\p{Cc}/u.test(multiline ? value.replace(/[\n\t]/g, "") : value)) {
    throw new Error(label + " contains control characters");
  }
  return value;
}

function bounded(value: string, label: string, limit: number): string {
  if (Array.from(value).length > limit) throw new Error(label + " exceeds " + limit + " characters");
  return value;
}

function multiline(value: unknown, label: string, limit: number, required = true): string {
  const result = bounded(text(value, label, true), label, limit);
  if (required && !strip(result)) throw new Error(label + " cannot be empty");
  return result;
}

function entityId(value: unknown, label: string): string {
  const id = typeof value === "string" ? strip(value) : "";
  if (!id) throw new Error(label + " cannot be empty");
  if (Array.from(id).length > 128 || /\p{Cc}/u.test(id)) throw new Error("invalid " + label);
  return text(id, label);
}

function token(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error("invalid " + label);
  return value;
}

export function projectId(value: unknown): string {
  return token(typeof value === "string" ? strip(value) : value, /^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$/, "project id");
}

function relativePath(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("file_range path cannot be empty");
  if (value.includes("\\") || /\p{Cc}/u.test(value)) throw new Error("file_range path contains control characters or backslashes");
  if (value.startsWith("/")) throw new Error("file_range path must be relative");
  const parts = text(value, "file_range path").split("/").filter(part => part && part !== ".");
  if (!parts.length) throw new Error("file_range path cannot be empty");
  for (const part of parts) {
    if (part === "..") throw new Error("file_range path cannot traverse with ..");
    if (/^[a-zA-Z]:/.test(part)) throw new Error("file_range path must be relative, not a drive path");
  }
  return bounded(parts.join("/"), "file_range path", 1024);
}

export { absolutePath } from "../files/location";
export { fileId } from "../files/identity";

function integer(value: unknown, label: string, low: number, high: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < low || value > high) {
    throw new Error(label + " must be an integer from " + low + " to " + high);
  }
  return value;
}

function range(raw: unknown): CommentFileRange {
  object(raw, "file_range range");
  fields(raw, ["startLine", "endLine"], ["startColumn", "endColumn"], "file_range range");
  const result: CommentFileRange = {
    startLine: integer(raw.startLine, "range.startLine", 1, 10_000_000),
    endLine: integer(raw.endLine, "range.endLine", 1, 10_000_000),
  };
  if ("startColumn" in raw) result.startColumn = integer(raw.startColumn, "range.startColumn", 0, 1_000_000);
  if ("endColumn" in raw) result.endColumn = integer(raw.endColumn, "range.endColumn", 0, 1_000_000);
  if (("startColumn" in raw) !== ("endColumn" in raw)) {
    throw new Error("range needs both startColumn and endColumn, or neither");
  }
  if (result.endLine < result.startLine ||
      (result.endLine === result.startLine && (result.endColumn ?? 0) < (result.startColumn ?? 0))) {
    throw new Error("range end must not be before its start");
  }
  return result;
}

function fileRange(raw: Fields): CommentFileRangeSubject {
  fields(raw, ["kind", "v", "fileId", "path", "range", "quote"],
    ["projectId", "resourceId", "revision", "contentHash", "before", "after", "headingPath", "language"], "file_range");
  const value: CommentFileRangeSubject = {
    kind: "file_range", v: 1, fileId: fileId(raw.fileId), path: relativePath(raw.path), range: range(raw.range),
    quote: multiline(raw.quote, "file_range quote", 4000),
  };
  if ("projectId" in raw) value.projectId = projectId(raw.projectId);
  if ("resourceId" in raw) value.resourceId = entityId(raw.resourceId, "subject resourceId");
  if ("revision" in raw) value.revision = token(raw.revision, /^[A-Za-z0-9][A-Za-z0-9._:+/-]{0,127}$/, "file_range revision");
  if ("contentHash" in raw) value.contentHash = token(raw.contentHash, /^[a-z0-9-]{1,16}:[A-Za-z0-9+/=_-]{1,128}$/, "file_range contentHash");
  for (const key of ["before", "after"] as const) {
    if (key in raw) value[key] = multiline(raw[key], "file_range " + key, 500, false);
  }
  if ("headingPath" in raw) {
    if (!Array.isArray(raw.headingPath) || raw.headingPath.length > 12) {
      throw new Error("file_range headingPath must be a list of at most 12");
    }
    value.headingPath = Array.from(raw.headingPath, item => {
      const heading = strip(text(item, "file_range heading"));
      if (!heading) throw new Error("file_range heading cannot be empty");
      return bounded(heading, "file_range heading", 200);
    });
  }
  if ("language" in raw) value.language = token(raw.language, /^[A-Za-z0-9][A-Za-z0-9._+/-]{0,63}$/, "file_range language");
  return value;
}

function fileRevision(raw: unknown): CommentFileRevision {
  object(raw, "file revision");
  fields(raw, ["commit"], ["branch"], "file revision");
  const out: CommentFileRevision = {
    commit: token(raw.commit, /^[0-9a-fA-F]{7,64}$/, "file revision commit").toLowerCase(),
  };
  if ("branch" in raw) {
    const branch = bounded(strip(text(raw.branch, "file revision branch")), "file revision branch", 256);
    if (!branch || branch.startsWith("-") || branch.includes("..") || branch.includes("\\") || /\s/.test(branch)) {
      throw new Error("invalid file revision branch");
    }
    out.branch = branch;
  }
  return out;
}

export function fileCapture(raw: unknown) {
  object(raw, "file");
  if (raw.kind !== "file" || raw.v !== 1) throw new Error("Invalid file capture");
  const optional = ["quote", "projectId", "revision"];
  if (raw.block === "list_item") optional.push("contentHash");
  fields(raw, ["kind", "v", "fileId", "startLine", "endLine", "block", "anchor"], optional, "file");
  const startLine = integer(raw.startLine, "startLine", 1, 10_000_000);
  const endLine = integer(raw.endLine, "endLine", 1, 10_000_000);
  if (endLine < startLine) throw new Error("endLine must not be before startLine");
  const block = blocks.find(item => item === raw.block);
  if (!block) throw new Error("invalid file block kind");
  const value: Omit<CommentFileSubject, "path"> = {
    kind: "file", v: 1, fileId: fileId(raw.fileId), startLine, endLine, block, anchor: multiline(raw.anchor, "file anchor", 6000),
  };
  if ("contentHash" in raw) value.contentHash = token(raw.contentHash, /^sha256:[0-9a-f]{64}$/, "file contentHash");
  if ("quote" in raw) value.quote = multiline(raw.quote, "file quote", 2000);
  if ("projectId" in raw) value.projectId = projectId(raw.projectId);
  if ("revision" in raw) value.revision = fileRevision(raw.revision);
  checkSize(value);
  return value;
}

/** What tells one element from every other: its project, its owner and the owner's own name for it. */
type ElementPlace = Pick<CommentElementSubject, "projectId" | "owner" | "elementId">;

function elementPlace(raw: Fields): ElementPlace {
  const elementId = bounded(text(raw.elementId, "element id"), "element id", 512);
  if (!elementId || strip(elementId) !== elementId) throw new Error("invalid element id");
  return {
    projectId: projectId(raw.projectId), owner: token(raw.owner, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "element owner"), elementId,
  };
}

export function elementKey(place: ElementPlace): string {
  const key = JSON.stringify([place.projectId, place.owner, place.elementId]);
  if (new TextEncoder().encode(key).length > ELEMENT_KEY_MAX_BYTES) throw new Error("element id is too long");
  return key;
}

/** The place that a stored key names. Anything but a key that `elementKey` wrote is refused. */
export function elementOfKey(key: unknown): ElementPlace {
  const parts: unknown = typeof key === "string" ? JSON.parse(key) : null;
  if (!Array.isArray(parts) || parts.length !== 3) throw new Error("invalid element key");
  const place = elementPlace({ projectId: parts[0], owner: parts[1], elementId: parts[2] });
  if (elementKey(place) !== key) throw new Error("invalid element key");
  return place;
}

function element(raw: Fields): CommentElementSubject {
  fields(raw, ["kind", "v", "owner", "elementId", "projectId", "title", "link"], [], "element");
  const title = bounded(strip(text(raw.title, "element title")), "element title", 200);
  if (!title) throw new Error("element title cannot be empty");
  const { projectId: project, owner, elementId } = elementPlace(raw);
  return {
    kind: "element", v: 1, owner, elementId, projectId: project, title,
    link: token(raw.link, /^lens:\/\/[^\s"<>\p{Cc}\p{Cs}]{1,2000}$/u, "element link"),
  };
}

function parse(raw: Fields): CommentSubject {
  const { kind } = raw;
  if (kind !== "task" && kind !== "decision" && kind !== "file_range" && kind !== "file" && kind !== "element") {
    throw new Error("unsupported comment subject kind");
  }
  if (raw.v !== 1) throw new Error("unsupported " + kind + " subject version");
  switch (kind) {
    case "task":
      fields(raw, ["kind", "v", "taskId"], [], kind);
      return { kind, v: 1, taskId: entityId(raw.taskId, "subject taskId") };
    case "decision":
      fields(raw, ["kind", "v", "decisionId"], [], kind);
      return { kind, v: 1, decisionId: entityId(raw.decisionId, "subject decisionId") };
    case "file_range": return fileRange(raw);
    case "element": return element(raw);
    case "file": {
      const { path, ...capture } = raw;
      return { ...fileCapture(capture), path: absolutePath(path) };
    }
  }
}

function checkSize(value: unknown) {
  if (new TextEncoder().encode(JSON.stringify(value)).length > SUBJECT_MAX_BYTES) {
    throw new Error("comment subject exceeds " + SUBJECT_MAX_BYTES + " bytes");
  }
}

export function validateSubject(raw: unknown): Subject {
  object(raw, "comment subject");
  const value = parse(raw);
  if (value.kind !== "file") checkSize(value);
  const key = value.kind === "task" ? value.taskId : value.kind === "decision" ? value.decisionId
    : value.kind === "element" ? elementKey(value) : fileId(value.fileId);
  return {
    kind: value.kind, version: value.v, key, value,
    projectId: "projectId" in value ? value.projectId ?? null : null,
    taskId: value.kind === "task" ? value.taskId : null,
    decisionId: value.kind === "decision" ? value.decisionId : null,
  };
}

/** Filters contain only key fields. A supplied v is ignored as in the existing reader. */
export function subjectFilter(raw: unknown): [CommentSubject["kind"] | "file_mark", string] {
  object(raw, "comment subject filter");
  const { kind } = raw;
  switch (kind) {
    case "task":
      fields(raw, ["kind", "taskId"], ["v"], "task filter");
      return [kind, entityId(raw.taskId, "subject taskId")];
    case "decision":
      fields(raw, ["kind", "decisionId"], ["v"], "decision filter");
      return [kind, entityId(raw.decisionId, "subject decisionId")];
    case "element":
      fields(raw, ["kind", "owner", "elementId", "projectId"], ["v"], "element filter");
      return [kind, elementKey(elementPlace(raw))];
    case "file_range":
    case "file":
    case "file_mark":
      fields(raw, ["kind", "fileId"], ["v"], "file filter");
      return [kind, fileId(raw.fileId)];
    default: throw new Error("unsupported comment subject kind");
  }
}
