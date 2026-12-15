// A page's source in Edit (iteration 6, rows C-048 to C-050): the app's code editor
// with the insert palette beside it. Save sends the content with the SHA-256 of the
// source as it was opened, and the write is refused when the file changed since.
import { Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { AlertTriangle, Save, X } from "lucide-react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { formatActorDisplay } from "@/lib/ticketOwnerDisplay";
import { useTicketOwnerDisplay } from "@/lib/ticketOwnerNamesCache";
import { isShortenedText } from "@/lib/transportTruncation";
import { Button } from "@/ui/design/primitives";
import {
  CodeMirrorViewer,
  readProjectDoc,
  writeProjectDoc,
  type ProjectDoc,
} from "@/ui/extensions/host";
import { PageSourcePreview } from "./PageSourcePreview";
import { parsePage } from "./pageFormat/parse";
import { pageComponentInsertSource } from "./pageComponents/registry";
import { addPluginToSource, insertBlockAtLine, syncTitleHeading } from "./projectDocumentModel";
import { ProjectPageComponentPalette } from "./ProjectPageComponentPalette";

// ---------------------------------------------------------------- the save guard

/** What a guarded page save sends (lane A2 builds the backend guard). */
export type PageSaveInput = Readonly<{
  projectId: string;
  kind: string;
  slug: string;
  /** The whole file as it should be written. */
  content: string;
  /** SHA-256 of the opened file, or the on-disk version explicitly compared before replacing. */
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

/** Older callers preflight the read. The actual write still needs an atomic guard. */
export const checkThenWritePage: ProjectPageWriter = async (input) => {
  const { projectId, kind, slug, expectedSha256 } = input;
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new PageChangedError();
  const latest = await readProjectDoc(projectId, kind, slug);
  if (latest.project_id !== projectId || latest.kind !== kind || latest.slug !== slug ||
      latest.sha256 !== expectedSha256 || typeof latest.content !== "string" ||
      isShortenedText(latest.content, input.content)) throw new PageChangedError();
  return writeProjectDoc(projectId, kind, slug, input.content, { expected_sha256: expectedSha256 });
};

type ReviewedSource = Readonly<{
  pageKey: string;
  sha256: string;
  onDisk: string;
  draft: string;
}>;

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

export type ExternalPageChange = Readonly<{
  sha256: string;
  author?: string | null;
  updatedAt?: number;
}>;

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
  externalChange,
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
  onSaveStart?(sent: string, reviewedSha256?: string): number | null;
  /** The save that holds fence `id` has ended (saved, refused or failed). */
  onSaveEnd?(id: number): void;
  /** Concurrent external update detected while this editor is open. */
  externalChange?: ExternalPageChange | null;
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
  const [liveExternal, setLiveExternal] = useState<ExternalPageChange | null>(null);
  const pageKey = JSON.stringify([projectId, doc.kind, doc.slug, doc.path, doc.sha256]);
  const [comparison, setComparison] = useState<ReviewedSource | null>(null);
  const [comparing, setComparing] = useState(false);
  const comparisonId = useRef(0);
  const writing = useRef(false);
  const activeExternal = externalChange ?? liveExternal;
  const isChanged = changed || Boolean(activeExternal);
  const reviewed = comparison?.pageKey === pageKey && comparison.draft === draft ? comparison : null;
  useEffect(() => {
    setLiveExternal(null);
  }, [pageKey]);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onProjectChange = (event: Event) => {
      if (writing.current) return;
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (!detail || typeof detail !== "object") return;
      const eventProjectId = detail.id ?? detail.project_id;
      if (eventProjectId !== projectId) return;
      const eventKind = detail.doc_kind ?? detail.kind;
      if (eventKind && eventKind !== doc.kind) return;
      const matchesSlug = detail.slug === doc.slug || detail.renamed_from === doc.slug;
      if (!matchesSlug) return;
      const nextSha = typeof detail.sha256 === "string" ? detail.sha256 : "";
      const renamed = detail.renamed_from === doc.slug && detail.slug !== doc.slug;
      if (!renamed && (!nextSha || nextSha === doc.sha256)) return;
      const author = typeof detail.author === "string" && detail.author.trim() ? detail.author.trim() : null;
      setLiveExternal({ sha256: nextSha, author });
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjectChange);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjectChange);
  }, [doc.kind, doc.sha256, doc.slug, projectId]);
  useEffect(() => {
    setComparison(null);
    setComparing(false);
    return () => { comparisonId.current++; };
  }, [pageKey, draft]);

  async function compare() {
    if (comparing || writing.current || savePending) return;
    const id = ++comparisonId.current;
    setError("");
    setComparison(null);
    setComparing(true);
    try {
      const latest = await readProjectDoc(projectId, doc.kind, doc.slug);
      if (comparisonId.current !== id) return;
      if (latest.project_id === projectId && latest.kind === doc.kind &&
          latest.slug !== doc.slug && latest.redirected_from === doc.slug) {
        throw new Error("This page was renamed. Load the newer version to open the renamed page.");
      }
      if (latest.path !== doc.path || latest.project_id !== projectId ||
          latest.kind !== doc.kind || latest.slug !== doc.slug) {
        throw new Error("Page location changed. Reopen this page before comparing.");
      }
      // The backend hashes raw bytes. Its editor text can have normalized
      // newlines, so hashing that text could select a different revision.
      if (typeof latest.content !== "string" || isShortenedText(latest.content, draft) ||
          !latest.sha256 || !/^[a-f0-9]{64}$/.test(latest.sha256)) {
        throw new Error("Could not verify the full saved revision. Your draft is still here.");
      }
      setComparison({ pageKey, sha256: latest.sha256, onDisk: latest.content, draft });
    } catch (err) {
      if (comparisonId.current === id) setError(err instanceof Error ? err.message : "Could not read the current version.");
    } finally {
      if (comparisonId.current === id) setComparing(false);
    }
  }
  const cursorLine = useRef(1);
  const [line, setLine] = useState(1);
  const dirty = draft !== source;
  const parsed = useMemo(() => parsePage(draft), [draft]);
  const plugins = parsed.page.frontmatter.plugins;
  const preview = useDeferredValue(parsed.page);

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
    async (contents: string = draft, overwrite?: ReviewedSource) => {
      if (saving || savePending || writing.current || comparing) return false;
      // Ctrl+S and the normal Save action can never authorize an overwrite after refusal;
      // before refusal, Save still sends the original opened expectedSha256 so the backend
      // refuses any concurrent change atomically.
      if (changed && !overwrite) return false;
      if (overwrite && (!isChanged || overwrite !== reviewed || overwrite.draft !== contents)) return false;
      if (isShortenedText(source, contents)) {
        setError("This page is incomplete. Reopen the full page before saving.");
        return false;
      }
      const fence = onSaveStart ? onSaveStart(contents, overwrite?.sha256) : null;
      if (onSaveStart && fence === null) return false;
      writing.current = true;
      setSaving(true);
      setError("");
      setComparison(null);
      try {
        const expectedSha256 = overwrite?.sha256 ?? await pageSha256(doc);
        const normalized = syncTitleHeading(contents, source);
        const saved = await writer({ projectId, kind: doc.kind, slug: doc.slug, content: normalized, expectedSha256 });
        setChanged(false);
        setLiveExternal(null);
        onSaved(saved, contents);
        return true;
      } catch (err) {
        if (isPageChangedError(err)) setChanged(true);
        else if ((err as { code?: unknown } | null)?.code === "page_missing")
          setError("This page is no longer there, so nothing was saved. Your edits are still here.");
        else setError(`Could not save this page. ${err instanceof Error ? err.message : String(err ?? "")}`.trim());
        return false;
      } finally {
        writing.current = false;
        setSaving(false);
        if (fence !== null) onSaveEnd?.(fence);
      }
    },
    [comparing, doc, draft, isChanged, onSaveEnd, onSaveStart, onSaved, projectId, reviewed, savePending, saving, source, writer],
  );

  const ownerDisplay = useTicketOwnerDisplay();
  const changeBannerText = (() => {
    const rawWho = activeExternal?.author;
    const who = rawWho ? formatActorDisplay(rawWho, (id) => ownerDisplay(projectId, id)).name : null;
    if (who) {
      return dirty
        ? `${who} saved a newer version — this page changed since you opened it, so nothing was saved. Compare before replacing it. Loading the newer version discards your draft.`
        : `${who} saved a newer version — this page changed since you opened it. Load the newer version to avoid editing stale text, or compare it with what you opened.`;
    }
    if (activeExternal && !changed && !dirty) {
      return "This page changed since you opened it. Load the newer version to avoid editing stale text, or compare it with what you opened.";
    }
    return "This page changed since you opened it, so nothing was saved. Compare before replacing it. Loading the newer version discards your draft.";
  })();

  return (
    <div className="lens-page-edit lens-page-edit-preview">
      <div className="lens-page-edit-main">
        <div className="lens-page-edit-bar">
          <span className="lens-page-edit-status" aria-live="polite">
            {saving || savePending
              ? "Saving…"
              : isChanged
                ? dirty
                  ? "Unsaved changes · newer version on disk"
                  : "Newer version on disk"
                : dirty
                  ? "Unsaved changes"
                  : "No changes yet"}
          </span>
          <Button type="button" size="xs" variant="ghost" onClick={onCancel} disabled={saving || savePending}>
            <X aria-hidden="true" className="lens-page-icon" />
            {dirty ? "Discard changes" : "Back to Read"}
          </Button>
          <Button type="button" size="xs" variant="primary" onClick={() => void save()} disabled={saving || savePending || changed || !dirty}>
            <Save aria-hidden="true" className="lens-page-icon" />
            Save and return to Read
          </Button>
        </div>
        {isChanged && !saving && (
          <div className="lens-page-edit-alert" role={error ? "status" : "alert"}>
            <AlertTriangle aria-hidden="true" className="lens-page-icon" />
            <span>{changeBannerText}</span>
            <Button type="button" size="xs" variant="ghost" disabled={comparing || savePending} onClick={() => void compare()}>
              {comparing ? "Comparing…" : "Compare"}
            </Button>
            <Button type="button" size="xs" variant="ghost" disabled={comparing || savePending} onClick={onReload}>
              Load the newer version
            </Button>
          </div>
        )}
        {isChanged && reviewed && <div className="lens-source-review">
          <div className="lens-source-pair">
            <section aria-label="On disk">
              <div className="lens-source-label">On disk</div><pre tabIndex={0}>{reviewed.onDisk}</pre>
            </section>
            <section aria-label="Your draft">
              <div className="lens-source-label">Your draft</div><pre tabIndex={0}>{reviewed.draft}</pre>
            </section>
          </div>
          {reviewed.onDisk === draft ? <p>Your draft matches the saved page.</p> :
            <Button type="button" size="xs" variant="primary" disabled={savePending || saving || !dirty}
              onClick={() => void save(reviewed.draft, reviewed)}>
              <Save aria-hidden="true" className="lens-page-icon" />
              Replace saved page with my draft
            </Button>}
        </div>}
        {error ? (
          <div className="lens-page-edit-alert" role="alert">
            <AlertTriangle aria-hidden="true" className="lens-page-icon" />
            <span>{error}</span>
          </div>
        ) : null}
        <div className="lens-source-pair">
          <div className="lens-source-column">
            <div className="lens-source-label">Markdown · line {line}</div>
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
                    setLine(position.line);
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
          <PageSourcePreview page={preview} />
        </div>
      </div>
      <ProjectPageComponentPalette plugins={plugins} projectId={projectId} onInsertSource={insert} onInsert={(definition) => insert(pageComponentInsertSource(definition))} onAddPlugin={addPlugin} disabled={saving} />
    </div>
  );
}
