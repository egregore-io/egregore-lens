// Save as new version, and Send to the owner. The reviewed file is never written: the
// edited page is a NEW file `<stem>-edit-N.html` beside it, plus `<stem>-edit-N.html.edits.json`
// with the change set (the old annotate tool's `instructions` + `operations`). Both go through the
// workspace's own new-file door (workspace.save_binary_file_copy: same folder, created exclusively,
// never over an existing file, read-only links refused), after a read that admits the file.
import engineSource from "../../../../../electron/mockupEditEngine.cjs?raw";
import { engineOps, type EditDraft, type EditOp } from "./elementEditModel";

export const EDITS_SCHEMA = "lens.mockup-edits.v1";

const nameOf = (path: string) => path.split(/[\\/]/).pop() ?? path;
const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, "");

/** `integrations-v2.html` → `integrations-v2-edit-N.html`, N one past the folder's highest. */
export function editFileName(sourceName: string, existing: readonly string[]): { name: string; number: number } {
  const ext = /\.html?$/i.exec(sourceName)?.[0] ?? ".html";
  const base = sourceName.slice(0, sourceName.length - ext.length).replace(/[-_]edit[-_]?\d+$/i, "");
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}-edit-(\\d+)\\.html?(?:\\.edits\\.json)?$`, "i");
  const taken = existing.map((name) => Number(pattern.exec(name)?.[1] ?? 0));
  const number = Math.max(0, ...taken) + 1;
  return { name: `${base}-edit-${number}${ext}`, number };
}

/** Whether the page builds its markup in a script (it has a script that runs). */
export function buildsInScript(html: string): boolean {
  return /<script\b(?![^>]*\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|text\/(?:template|html|x-template|plain)))[^>]*>/i.test(html);
}

const scriptJson = (value: unknown) =>
  JSON.stringify(value).replace(/</g, "\\u003c").replace(new RegExp(String.fromCharCode(0x2028), "g"), "\\u2028")
    .replace(new RegExp(String.fromCharCode(0x2029), "g"), "\\u2029");

/**
 * The edited page: the reviewed file's own bytes, its scripts kept, plus one script that replays
 * the change set once the page has drawn itself and again whenever its script draws a part afresh
 * (option 4: "View state" still works). Changes are found by selector, in order.
 */
export function buildSavedHtml(original: string, draft: Pick<EditDraft, "ops">, meta: { source: string; editsFile: string }): string {
  const ops = engineOps({ ops: draft.ops, undone: [] });
  const script = `<script data-lens-edits="${EDITS_SCHEMA}">\n// Lens: ${draft.ops.length} change${draft.ops.length === 1 ? "" : "s"} to ${meta.source.replace(/[^\w .-]/g, "")}, replayed on load. The change set: ${meta.editsFile.replace(/[^\w .-]/g, "")}\n${engineSource.replace(/\bif \(typeof module !== "undefined"[^\n]*\n?/, "")}\n;(function () { mockupEditEngine(document).replay(${scriptJson(ops)}); })();\n</script>\n`;
  const at = original.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
  if (at >= 0) return original.slice(0, at) + script + original.slice(at);
  const html = original.search(/<\/html\s*>(?![\s\S]*<\/html\s*>)/i);
  if (html >= 0) return original.slice(0, html) + script + original.slice(html);
  return original + "\n" + script;
}

export type SavedEdit = {
  sourcePath: string;
  savedPath: string;
  editsPath: string;
  number: number;
  count: number;
  scripted: boolean;
  /** The reviewed file has other content by now: the edits were made on the page before it. */
  changedSince: boolean;
};

/** The change set, as the owner reads it (edits.json). */
export function buildEditsJson(input: {
  sourcePath: string;
  savedPath: string;
  sourceHash: string;
  savedBy: string;
  owner: string | null;
  scripted: boolean;
  ops: readonly EditOp[];
  at?: Date;
}) {
  const source = nameOf(input.sourcePath);
  const saved = nameOf(input.savedPath);
  return {
    schema: EDITS_SCHEMA,
    about: `${input.savedBy} edited ${source} in Lens Mock-ups and saved it as ${saved}. These operations, in order, turn the source into ${saved}. ` +
      "Carry them into the page's source exactly; do not re-interpret them.",
    source,
    source_path: input.sourcePath,
    source_hash: input.sourceHash,
    saved_as: saved,
    saved_path: input.savedPath,
    saved_by: input.savedBy,
    saved_at: (input.at ?? new Date()).toISOString(),
    owner: input.owner,
    // Option 4: a page that builds its markup in a script keeps it; the changes replay on load.
    replay: input.scripted ? "script" : "load",
    viewports: [...new Set(input.ops.map((op) => op.viewport))],
    instructions: input.ops.map((op, i) => `${i + 1}. ${op.instruction}`),
    operations: input.ops.map((op, i) => ({
      n: i + 1,
      kind: op.kind,
      selector: op.selector,
      key: op.key,
      quote: op.quote,
      before: op.before,
      after: op.after,
      instruction: op.instruction,
      viewport: op.viewport,
      ...(op.note ? { note: { number: op.note.number, text: op.note.text } } : {}),
    })),
  };
}

/** The one message the owner gets: full paths, the plain-word steps, selectors and review keys. */
export function buildSendMessage(input: {
  by: string;
  title: string;
  saved: SavedEdit;
  ops: readonly EditOp[];
  extra?: string;
}): string {
  const { saved, ops } = input;
  const n = ops.length;
  const lines: string[] = [];
  lines.push(
    `${input.by} edited ${input.title} and saved it as a new version (${n} change${n === 1 ? "" : "s"}). Please make these changes in the page's source` +
      (saved.scripted ? ". The page builds its markup in its script, so change it there, then save the next version." : ", then save the next version."),
  );
  lines.push("");
  lines.push(saved.changedSince
    ? `Reviewed file: ${saved.sourcePath}. It has changed since: these edits were made on the page before that, so keep what is new in it.`
    : `Reviewed file, unchanged: ${saved.sourcePath}`);
  lines.push(`Edited copy: ${saved.savedPath}`);
  lines.push(`Change set: ${saved.editsPath}`);
  lines.push("");
  ops.forEach((op, i) => {
    const note = op.note ? ` This answers note #${op.note.number}: "${op.note.text.trim()}"` : "";
    lines.push(`${i + 1}. ${op.what}: ${op.step ?? lowerFirst(op.instruction.replace(/\.$/, ""))}.${note}`);
    lines.push(`   ${op.selector}${op.key ? ` · key ${op.key}` : ""}`);
  });
  // Option 9: each change records the view it was made in.
  const views = [...new Set(ops.map((op) => op.viewport))];
  lines.push("");
  lines.push(`Made in the ${listWords(views.map(viewWords))}. The page uses one file for both views.`);
  const extra = input.extra?.trim();
  if (extra) {
    lines.push("");
    lines.push(`${input.by} adds: "${extra}"`);
  }
  return lines.join("\n");
}

/** The send's own key, as Nexus takes one: at most 128 of A–Z, a–z, 0–9, ".", "_", ":" and "-". */
export function editSendKey(savedPath: string, now = Date.now()): string {
  const name = (savedPath.split(/[\\/]/).pop() ?? "edit").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80);
  return `lens-mockup-edit:${name}:${now.toString(36)}`;
}

const lowerFirst = (s: string) => (s ? s[0]!.toLowerCase() + s.slice(1) : s);
const listWords = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
const viewWords = (viewport: string) => {
  const [kind, width] = viewport.split(" ");
  return `${kind} view${width ? ` (${width} px)` : ""}`;
};

type Workspace = {
  readFile(path: string, cwd?: string | null, maxBytes?: number | null, visitId?: string | null): Promise<{
    path: string; contents: string; truncated: boolean; binary: boolean; content_hash?: string | null;
  }>;
  readTree(path: string, options?: { maxDepth?: number | null }): Promise<{ root: { children?: { name: string }[] } }>;
  saveBinaryFileCopy(input: {
    sourcePath: string; copyPath?: string | null; bytes: Uint8Array; actionId: string; visitId: string | null;
  }): Promise<{ path: string; status: string; message: string | null }>;
};

type Content = (path: string, version: number) => Promise<{ data_url: string; source_hash?: string | null }>;

const MAX_PAGE_BYTES = 16 * 1024 * 1024;

/** The page a person sees and edits: a review version by its number and the hash of its bytes. */
export type ShownPage = { version: number; sourceHash: string };

/** That page's own text, as kept with its version. The file itself may hold something newer by now. */
async function shownText(content: Content, path: string, shown: ShownPage | null): Promise<string> {
  const kept = shown && await content(path, shown.version).catch(() => null);
  if (!kept?.data_url || kept.source_hash !== shown?.sourceHash) {
    throw new Error("Not saved: Lens could not read the page as you saw it. Your changes are still here.");
  }
  const bytes = Uint8Array.from(atob(kept.data_url.slice(kept.data_url.indexOf(",") + 1)), (c) => c.charCodeAt(0));
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/**
 * Write `<stem>-edit-N.html` and its edits.json beside the reviewed file, from the page as it was
 * shown. Reads the reviewed file (which admits it for this visit), never writes it, and creates
 * each new file exclusively.
 */
export async function saveEditVersion(input: {
  workspace: Workspace;
  content: Content;
  sourcePath: string;
  shown: ShownPage | null;
  draft: Pick<EditDraft, "ops">;
  savedBy: string;
  owner: string | null;
}): Promise<SavedEdit> {
  const { workspace, sourcePath, draft } = input;
  if (!draft.ops.length) throw new Error("There are no changes to save.");
  const visitId = `mockup-edit-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const read = await workspace.readFile(sourcePath, null, MAX_PAGE_BYTES, visitId);
  if (read.binary || read.truncated) throw new Error(`${nameOf(sourcePath)} is too large to save a copy of here.`);
  const original = await shownText(input.content, sourcePath, input.shown);
  const sourceHash = `sha256:${input.shown!.sourceHash}`;
  const folder = folderOf(sourcePath);
  const tree = await workspace.readTree(folder, { maxDepth: 1 });
  const names = (tree.root?.children ?? []).map((child) => child.name);
  const { name, number } = editFileName(nameOf(sourcePath), names);
  const savedPath = `${folder}/${name}`;
  const editsPath = `${savedPath}.edits.json`;
  const scripted = buildsInScript(original);
  const html = buildSavedHtml(original, draft, { source: nameOf(sourcePath), editsFile: nameOf(editsPath) });
  const edits = buildEditsJson({
    sourcePath, savedPath, sourceHash, savedBy: input.savedBy, owner: input.owner, scripted, ops: draft.ops,
  });
  const encode = (text: string) => new TextEncoder().encode(text);
  const action = `mockup-edit:${savedPath}:${Date.now().toString(36)}`;
  const page = await workspace.saveBinaryFileCopy({ sourcePath, copyPath: savedPath, bytes: encode(html), actionId: `${action}:html`, visitId });
  if (page.status !== "saved") throw new Error(page.message || `Could not save ${name}.`);
  const json = await workspace.saveBinaryFileCopy({
    sourcePath, copyPath: editsPath, bytes: encode(`${JSON.stringify(edits, null, 2)}\n`), actionId: `${action}:edits`, visitId,
  });
  if (json.status !== "saved") throw new Error(json.message || `Saved ${name}, but not its change set.`);
  return { sourcePath, savedPath: page.path || savedPath, editsPath: json.path || editsPath, number, count: draft.ops.length, scripted, changedSince: read.content_hash !== sourceHash };
}
