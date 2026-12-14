// A page's source in Edit (iteration 6, rows C-048 to C-050): the app's code editor
// with the insert palette beside it. Save sends the content with the SHA-256 of the
// source as it was opened, and the write is refused when the file changed since.
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { AlertTriangle, Save, X } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import {
  CodeMirrorViewer,
  readProjectDoc,
  writeProjectDoc,
  type ProjectDoc,
} from "@/ui/extensions/host";
import { parsePage } from "./pageFormat/parse";
import { pageComponentInsertSource } from "./pageComponents/registry";
import { addPluginToSource, insertBlockAtLine } from "./projectDocumentModel";
import { ProjectPageComponentPalette } from "./ProjectPageComponentPalette";

// ---------------------------------------------------------------- the save guard

/** What a guarded page save sends (lane A2 builds the backend guard). */
export type PageSaveInput = Readonly<{
  projectId: string;
  kind: string;
  slug: string;
  /** The whole file as it should be written. */
  content: string;
  /** SHA-256 (lower-case hex) of the file as it was opened; the write is refused if the file differs. */
  expectedSha256: string;
}>;

/** Writes a page or rejects with a PageChangedError when the file changed since it was opened. */
export type ProjectPageWriter = (input: PageSaveInput) => Promise<ProjectDoc>;

/** The file changed on disk after it was opened; nothing was written. */
export class PageChangedError extends Error {
  readonly code = "page-changed";

  constructor(message = "This page changed since you opened it. Nothing was saved.") {
    super(message);
    this.name = "PageChangedError";
  }
}

/**
 * A refusal from the guard: ours, or the backend's ProjectPageRefusedError with code
 * `page_changed` (lane A2), or a message saying so.
 */
export function isPageChangedError(error: unknown): boolean {
  if (error instanceof PageChangedError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "page_changed" || code === "page-changed") return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /expected_sha256|changed since|sha256 mismatch|stale write/i.test(message);
}

/** Lower-case hex SHA-256 of the text as UTF-8. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The hash of a page as read: the backend's own when it sends one, else computed. */
export async function pageSha256(doc: Pick<ProjectDoc, "content"> & { sha256?: unknown }): Promise<string> {
  return typeof doc.sha256 === "string" && doc.sha256 ? doc.sha256 : sha256Hex(doc.content ?? "");
}

/**
 * The writer the page uses until the backend guard lands (lane A2): re-read the
 * file, refuse when its hash is not the expected one, then write. A write from
 * elsewhere between the read and the write is not caught here; the backend's
 * `expected_sha256` closes that gap.
 */
export const checkThenWritePage: ProjectPageWriter = async (input) => {
  const latest = await readProjectDoc(input.projectId, input.kind, input.slug);
  if ((await pageSha256(latest)) !== input.expectedSha256) throw new PageChangedError();
  return writeProjectDoc(input.projectId, input.kind, input.slug, input.content);
};

// ---------------------------------------------------------------- the editor

/** The part of the app's code editor (CodeMirrorViewer) the page uses. */
export type PageSourceEditorProps = {
  contents: string;
  editable?: boolean;
  savePending?: boolean;
  dirty?: boolean;
  path: string;
  onChange?: (contents: string) => void;
  onCursorChange?: (position: { line: number; column: number }) => void;
  onSave?: (contents: string) => void | boolean | Promise<void | boolean>;
};

export function ProjectPageSource({
  doc,
  source,
  projectId,
  writer,
  onSaved,
  onCancel,
  onReload,
  initialDraft,
  onDraftChange,
  savePending = false,
  onSaveStart,
  onSaveEnd,
  Editor = CodeMirrorViewer as ComponentType<PageSourceEditorProps>,
}: {
  /** The page as opened: its hash is the save's base. */
  doc: ProjectDoc;
  /** The source as opened (the whole file). */
  source: string;
  /** Unsaved text kept from an earlier visit to Edit (it outlives Read). */
  initialDraft?: string;
  /** Every change to the text, so the page can keep it while Read is shown. */
  onDraftChange?(draft: string): void;
  /** A save of this page is still out (sent from an earlier editor): Save waits for it. */
  savePending?: boolean;
  /**
   * A save starts with this text: the page takes its save fence and returns the
   * fence's id, or null while another save of the page is still out (nothing is sent).
   */
  onSaveStart?(sent: string): number | null;
  /** The save that holds fence `id` has ended (saved, refused or failed). */
  onSaveEnd?(id: number): void;
  projectId: string;
  writer: ProjectPageWriter;
  /** The saved page and the text that was sent; the caller settles the draft (and returns to Read). */
  onSaved(doc: ProjectDoc, sent: string): void;
  /** Back to Read without saving. */
  onCancel(): void;
  /** Read the page again (after a refused save), dropping these edits. */
  onReload(): void;
  /** The code editor; the app's own unless a test passes another. */
  Editor?: ComponentType<PageSourceEditorProps>;
}) {
  const [draft, setDraft] = useState(initialDraft ?? source);
  const reportDraft = useRef(onDraftChange);
  reportDraft.current = onDraftChange;
  useEffect(() => {
    reportDraft.current?.(draft);
  }, [draft]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [changed, setChanged] = useState(false);
  const [compared, setCompared] = useState<string | null>(null);
  async function compare() {
    try {
      const latest = await readProjectDoc(projectId, doc.kind, doc.slug);
      if (latest.path !== doc.path || latest.project_id !== projectId) throw new Error("Page location changed.");
      setCompared(latest.content ?? latest.body);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read the current version.");
    }
  }
  const cursorLine = useRef(1);
  const dirty = draft !== source;
  const parsed = useMemo(() => parsePage(draft), [draft]);
  const plugins = parsed.page.frontmatter.plugins;

  const insert = useCallback(
    (fragment: string) => {
      const at = cursorLine.current;
      setDraft(current => insertBlockAtLine(current, at, fragment).source);
      cursorLine.current = insertBlockAtLine(draft, at, fragment).line;
    },
    [draft],
  );

  const addPlugin = useCallback((pluginId: string) => {
    setDraft((current) => addPluginToSource(current, pluginId));
  }, []);

  const save = useCallback(
    async (contents: string = draft) => {
      if (saving || savePending) return false;
      const fence = onSaveStart ? onSaveStart(contents) : null;
      if (onSaveStart && fence === null) return false;
      setSaving(true);
      setError("");
      setChanged(false);
      try {
        const expectedSha256 = await pageSha256(doc);
        const saved = await writer({ projectId, kind: doc.kind, slug: doc.slug, content: contents, expectedSha256 });
        onSaved(saved, contents);
        return true;
      } catch (err) {
        if (isPageChangedError(err)) setChanged(true);
        else if ((err as { code?: unknown } | null)?.code === "page_missing")
          setError("This page is no longer there, so nothing was saved. Your edits are still here.");
        else setError(`Could not save this page. ${err instanceof Error ? err.message : String(err ?? "")}`.trim());
        return false;
      } finally {
        setSaving(false);
        if (fence !== null) onSaveEnd?.(fence);
      }
    },
    [doc, draft, onSaveEnd, onSaveStart, onSaved, projectId, savePending, saving, writer],
  );

  return (
    <div className="lens-page-edit">
      <div className="lens-page-edit-main">
        <div className="lens-page-edit-bar">
          <span className="lens-page-edit-status" aria-live="polite">
            {saving || savePending ? "Saving…" : dirty ? "Unsaved changes" : "No changes yet"}
          </span>
          <Button type="button" size="xs" variant="ghost" onClick={onCancel} disabled={saving || savePending}>
            <X aria-hidden="true" className="lens-page-icon" />
            {dirty ? "Discard changes" : "Back to Read"}
          </Button>
          <Button type="button" size="xs" variant="primary" onClick={() => void save()} disabled={saving || savePending || !dirty}>
            <Save aria-hidden="true" className="lens-page-icon" />
            Save and return to Read
          </Button>
        </div>
        {changed ? (
          <div className="lens-page-edit-alert" role="alert">
            <AlertTriangle aria-hidden="true" className="lens-page-icon" />
            <span>This page changed since you opened it, so nothing was saved. Your edits are still here.</span>
            <Button type="button" size="xs" variant="ghost" onClick={() => void compare()}>Compare</Button>
            <Button type="button" size="xs" variant="ghost" onClick={onReload}>
              Load the newer version
            </Button>
          </div>
        ) : null}
        {changed && compared != null && <div className="lens-page-compare">
          <section><strong>On disk</strong><pre>{compared}</pre></section>
          <section><strong>Your draft</strong><pre>{draft}</pre></section>
        </div>}
        {error ? (
          <div className="lens-page-edit-alert" role="alert">
            <AlertTriangle aria-hidden="true" className="lens-page-icon" />
            <span>{error}</span>
          </div>
        ) : null}
        <div className="lens-page-editor">
          <Suspense fallback={<div className="lens-page-editor-loading">Loading the editor…</div>}>
            <Editor
              contents={draft}
              editable
              savePending={saving || savePending}
              dirty={dirty}
              path={doc.path || `${doc.slug}.md`}
              onChange={setDraft}
              onCursorChange={(position) => {
                cursorLine.current = position.line;
              }}
              onSave={(contents) => save(contents)}
            />
          </Suspense>
        </div>
        {parsed.errors.length ? (
          <ul className="lens-page-problems" aria-label="Problems in this page">
            {parsed.errors.map((problem, index) => (
              <li key={`${problem.code}:${problem.range.startLine}:${index}`}>
                <span className="lens-page-problem-line">Line {problem.range.startLine}</span> {problem.message}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <ProjectPageComponentPalette plugins={plugins} projectId={projectId} onInsertSource={insert} onInsert={(definition) => insert(pageComponentInsertSource(definition))} onAddPlugin={addPlugin} disabled={saving} />
    </div>
  );
}
