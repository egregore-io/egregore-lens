import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.mjs?url";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Eraser,
  Highlighter,
  Lock,
  MoreHorizontal,
  PanelLeft,
  PenTool,
  Plus,
  Redo2,
  Search,
  Signature,
  StickyNote,
  Type,
  Undo2,
} from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { useLensRuntimeOptional } from "@/runtime";
import {
  clearRelocatedPdfViewerSnapshot,
  isSurfacePreserving,
  peekRelocatedPdfViewerSnapshot,
  saveRelocatedPdfViewerSnapshot,
  type RelocatedPdfViewerSnapshot,
} from "@/stores/workbench/explorer";
import type { WorkspaceFileReadResult } from "@/lib/types";
import {
  applyPdfEditsToBytes,
  cloneSnapshot,
  createInitialSnapshot,
  hasStructuralPageChanges,
  inspectPdfMetadata,
  snapshotsEqual,
  type HighlightSwatch,
  type PdfAnnotation,
  type PdfEditSnapshot,
  type PdfFormFieldMeta,
  type PdfPageViewportGeometry,
  type PdfTool,
} from "./pdf/pdfDocumentModel";
import { PdfPageSheet, PdfPageThumb, type PdfSearchHit } from "./pdf/PdfPageSheet";
import { PdfSignDrawer, type SavedVisualSignature } from "./pdf/PdfSignDrawer";
import { sha256Hex } from "./pdf/pdfSha256";
import type { PdfCommitBaselineOptions, PdfEditorBridge } from "./pdf/useBinaryPdfEditing";
import "./pdf/PdfEditor.css";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

type ZoomMode = "fit" | "75" | "100" | "125";

const ZOOM_PX: Record<ZoomMode, number> = {
  fit: 680,
  "75": 520,
  "100": 680,
  "125": 840,
};

export interface PdfFileViewerProps {
  surfaceId?: string | null;
  file: WorkspaceFileReadResult;
  editable?: boolean;
  saving?: boolean;
  hasDigitalSignature?: boolean;
  needsSignedWriteConsent?: boolean;
  sigWarningDismissed?: boolean;
  suppressSigWarning?: boolean;
  onDismissSigWarning?: () => void;
  onDiscardEdits?: () => void;
  onSaveCopy?: () => void;
  onRegisterBridge?: (bridge: PdfEditorBridge | null) => void;
  onDirtyChange?: (dirty: boolean, structural: boolean, revision?: number) => void;
  onDigitalSignatureDetected?: (signed: boolean) => void;
  onFindReady?: (openFind: (() => void) | null) => void;
  onOpenDefault?: (path: string) => void;
}

export function PdfFileViewer({
  surfaceId = null,
  file,
  editable = false,
  saving = false,
  hasDigitalSignature = false,
  needsSignedWriteConsent,
  sigWarningDismissed = false,
  suppressSigWarning = false,
  onDismissSigWarning,
  onDiscardEdits,
  onSaveCopy,
  onRegisterBridge,
  onDirtyChange,
  onDigitalSignatureDetected,
  onFindReady,
  onOpenDefault,
}: PdfFileViewerProps) {
  const runtime = useLensRuntimeOptional();
  const title = useMemo(() => fileName(file.path), [file.path]);
  const initialRelocated = useMemo<RelocatedPdfViewerSnapshot | null>(() => {
    if (!surfaceId || !isSurfacePreserving(surfaceId)) return null;
    const snap = peekRelocatedPdfViewerSnapshot(surfaceId);
    if (!snap || snap.filePath !== file.path) return null;
    return snap;
    // Only seed on initial mount; subsequent file.path changes load fresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const pendingRelocatedRestoreRef = useRef<RelocatedPdfViewerSnapshot | null>(initialRelocated);

  const [loadState, setLoadState] = useState<"loading" | "ready" | "encrypted" | "error">("loading");
  const [reloadingBaseline, setReloadingBaseline] = useState(false);
  const canMutate = Boolean(editable && !saving && loadState === "ready" && !reloadingBaseline);
  const isBusySaving = Boolean(saving || reloadingBaseline);
  const [statusMsg, setStatusMsg] = useState("Preparing PDF");
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [unlockedPassword, setUnlockedPassword] = useState<string | undefined>(undefined);

  const [pdfDoc, setPdfDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [extraPdfDocs, setExtraPdfDocs] = useState<Map<string, pdfjs.PDFDocumentProxy>>(() => new Map());
  const extraPdfDocsRef = useRef(extraPdfDocs);
  extraPdfDocsRef.current = extraPdfDocs;
  const baseBytesRef = useRef<Uint8Array | null>(null);
  const baseSha256Ref = useRef<string | null>(null);
  const extraSourcesRef = useRef<Map<string, Uint8Array>>(
    new Map(initialRelocated?.extraSources ?? []),
  );
  const initialFormValuesRef = useRef<Record<string, string | boolean>>({});
  const originalNumPagesRef = useRef(initialRelocated?.originalNumPages ?? 0);
  const pageViewportsRef = useRef<Map<string, PdfPageViewportGeometry>>(new Map());

  const [formFields, setFormFields] = useState<PdfFormFieldMeta[]>([]);
  const [savedBaseline, setSavedBaseline] = useState<PdfEditSnapshot>(() =>
    initialRelocated
      ? cloneSnapshot(initialRelocated.savedBaseline as PdfEditSnapshot)
      : createInitialSnapshot(0),
  );
  const [snapshot, setSnapshot] = useState<PdfEditSnapshot>(() =>
    initialRelocated
      ? cloneSnapshot(initialRelocated.snapshot as PdfEditSnapshot)
      : createInitialSnapshot(0),
  );
  const [undoStack, setUndoStack] = useState<PdfEditSnapshot[]>(() =>
    initialRelocated
      ? (initialRelocated.undoStack as PdfEditSnapshot[]).map(cloneSnapshot)
      : [],
  );
  const [redoStack, setRedoStack] = useState<PdfEditSnapshot[]>(() =>
    initialRelocated
      ? (initialRelocated.redoStack as PdfEditSnapshot[]).map(cloneSnapshot)
      : [],
  );
  const [editRevision, setEditRevision] = useState(() => initialRelocated?.editRevision ?? 0);

  const [railOpen, setRailOpen] = useState(true);
  const [activePageIdx, setActivePageIdx] = useState(() => initialRelocated?.activePageIdx ?? 0);
  const [zoom, setZoom] = useState<ZoomMode>("fit");
  const [tool, setTool] = useState<PdfTool>("select");
  const [swatch, setSwatch] = useState<HighlightSwatch>("yellow");
  const [moreOpen, setMoreOpen] = useState(false);

  const [findQuery, setFindQuery] = useState("");
  const [searchHits, setSearchHits] = useState<PdfSearchHit[]>([]);
  const [currentHitIdx, setCurrentHitIdx] = useState(0);

  const containerRef = useRef<HTMLElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const insertFileRef = useRef<HTMLInputElement | null>(null);
  const pageElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const stageRef = useRef<HTMLDivElement | null>(null);
  const loadGenRef = useRef(0);
  const activeLoadingTaskRef = useRef<pdfjs.PDFDocumentLoadingTask | null>(null);
  const activePdfDocRef = useRef<pdfjs.PDFDocumentProxy | null>(null);
  const reloadingBaselineRef = useRef(false);
  reloadingBaselineRef.current = reloadingBaseline;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const savedBaselineRef = useRef(savedBaseline);
  savedBaselineRef.current = savedBaseline;
  const unlockedPasswordRef = useRef(unlockedPassword);
  unlockedPasswordRef.current = unlockedPassword;
  const loadStateRef = useRef(loadState);
  loadStateRef.current = loadState;
  const canMutateRef = useRef(canMutate);
  canMutateRef.current = canMutate;
  const editRevisionRef = useRef(editRevision);
  editRevisionRef.current = editRevision;
  const undoStackRef = useRef(undoStack);
  undoStackRef.current = undoStack;
  const redoStackRef = useRef(redoStack);
  redoStackRef.current = redoStack;
  const activePageIdxRef = useRef(activePageIdx);
  activePageIdxRef.current = activePageIdx;
  const filePathRef = useRef(file.path);
  filePathRef.current = file.path;
  const editableRef = useRef(editable);
  editableRef.current = editable;
  const surfaceIdRef = useRef(surfaceId);
  surfaceIdRef.current = surfaceId;
  const onDigitalSignatureDetectedRef = useRef(onDigitalSignatureDetected);
  onDigitalSignatureDetectedRef.current = onDigitalSignatureDetected;

  const formFieldsByName = useMemo(() => {
    const map = new Map<string, PdfFormFieldMeta>();
    for (const f of formFields) map.set(f.name, f);
    return map;
  }, [formFields]);

  const openBytesIntoViewer = useCallback(
    async (
      bytes: Uint8Array,
      sha256: string,
      options: {
        resetSnapshot: boolean;
        password?: string;
        expectedSnapshotRevision?: number;
      },
    ): Promise<{ loaded: boolean; hasDigitalSignature?: boolean; reason?: string }> => {
      const myGen = ++loadGenRef.current;
      const startEditRevision = editRevisionRef.current;
      reloadingBaselineRef.current = true;
      canMutateRef.current = false;
      setReloadingBaseline(true);

      const prevDoc = activePdfDocRef.current as { destroy?: () => Promise<void> } | null;
      activePdfDocRef.current = null;
      if (prevDoc && typeof prevDoc.destroy === "function") {
        void prevDoc.destroy().catch(() => {});
      }
      if (activeLoadingTaskRef.current) {
        void activeLoadingTaskRef.current.destroy().catch(() => {});
        activeLoadingTaskRef.current = null;
      }
      baseBytesRef.current = bytes;
      baseSha256Ref.current = sha256;
      const passwordToUse = options.password ?? unlockedPasswordRef.current;

      try {
        const loadingTask = pdfjs.getDocument({
          data: bytes.slice(),
          ...(passwordToUse ? { password: passwordToUse } : {}),
        });
        activeLoadingTaskRef.current = loadingTask;
        const doc = await loadingTask.promise;
        if (loadGenRef.current !== myGen) {
          const staleDoc = doc as unknown as { destroy?: () => Promise<void> };
          if (typeof staleDoc.destroy === "function") {
            void staleDoc.destroy().catch(() => {});
          }
          void loadingTask.destroy().catch(() => {});
          return { loaded: false, reason: "Superseded by a newer PDF load." };
        }
        activePdfDocRef.current = doc;
        setPdfDoc(doc);
        originalNumPagesRef.current = doc.numPages;

        let fields: PdfFormFieldMeta[] = [];
        let signed = false;
        try {
          const meta = await inspectPdfMetadata(bytes, passwordToUse);
          fields = meta.formFields;
          signed = meta.hasDigitalSignature;
        } catch {
          // Keep viewer functional even if pdf-lib metadata inspection declines exotic encryption.
        }
        if (loadGenRef.current !== myGen) {
          return { loaded: false, reason: "Superseded by a newer PDF load." };
        }

        const initialForms = Object.fromEntries(fields.map((f) => [f.name, f.value]));
        initialFormValuesRef.current = initialForms;
        setFormFields(fields);
        onDigitalSignatureDetectedRef.current?.(signed);

        // Never overwrite a snapshot that received newer edits after this reload started.
        const noNewerEdits =
          editRevisionRef.current === startEditRevision &&
          (options.expectedSnapshotRevision === undefined ||
            editRevisionRef.current === options.expectedSnapshotRevision);
        if (options.resetSnapshot && noNewerEdits) {
          pageViewportsRef.current.clear();
          const pendingRestore = pendingRelocatedRestoreRef.current;
          if (pendingRestore && pendingRestore.filePath === filePathRef.current) {
            pendingRelocatedRestoreRef.current = null;
            extraSourcesRef.current = new Map(pendingRestore.extraSources);
            setActivePageIdx((cur) => Math.max(0, Math.min(cur, Math.max(0, doc.numPages - 1))));
          } else {
            pendingRelocatedRestoreRef.current = null;
            const initSnap = createInitialSnapshot(doc.numPages, initialForms);
            setSavedBaseline(cloneSnapshot(initSnap));
            setSnapshot(initSnap);
            setUndoStack([]);
            setRedoStack([]);
            setActivePageIdx((cur) => Math.max(0, Math.min(cur, Math.max(0, doc.numPages - 1))));
          }
        }
        setLoadState("ready");
        setPasswordError(null);
        setStatusMsg(`Page 1 of ${doc.numPages}`);
        return { loaded: true, hasDigitalSignature: signed };
      } catch (err) {
        if (loadGenRef.current !== myGen) {
          return { loaded: false, reason: "Superseded by a newer PDF load." };
        }
        const name = (err as { name?: string })?.name;
        if (name === "PasswordException") {
          setLoadState("encrypted");
          setStatusMsg("Password-protected PDF");
          if (passwordToUse) setPasswordError("Incorrect password — try again.");
          return {
            loaded: false,
            reason: "Unlock this password-protected PDF before editing.",
          };
        }
        const msg = err instanceof Error ? err.message : "PDF render failed";
        setLoadState("error");
        setStatusMsg(msg);
        return { loaded: false, reason: msg };
      } finally {
        if (loadGenRef.current === myGen) {
          reloadingBaselineRef.current = false;
          setReloadingBaseline(false);
        }
      }
    },
    [],
  );

  const openBytesIntoViewerRef = useRef(openBytesIntoViewer);
  openBytesIntoViewerRef.current = openBytesIntoViewer;

  // Load PDF bytes (artifact server first, workspace chunked read fallback).
  useEffect(() => {
    let cancelled = false;
    const myGen = ++loadGenRef.current;
    if (activeLoadingTaskRef.current) {
      void activeLoadingTaskRef.current.destroy();
      activeLoadingTaskRef.current = null;
    }
    baseBytesRef.current = null;
    baseSha256Ref.current = null;
    pageViewportsRef.current.clear();
    setLoadState("loading");
    setStatusMsg("Loading PDF");
    setPasswordError(null);

    const loadSource = async (): Promise<
      { kind: "bytes"; bytes: Uint8Array } | { kind: "url"; url: string } | null
    > => {
      let fallbackUrl: string | null = null;
      if (runtime?.artifacts?.artifactUrlForPath) {
        try {
          const url = await runtime.artifacts.artifactUrlForPath("project", file.path);
          fallbackUrl = url;
          const resp = await fetch(url, { cache: "no-store" });
          if (resp.ok) {
            return { kind: "bytes", bytes: new Uint8Array(await resp.arrayBuffer()) };
          }
        } catch {
          // Fall through to workspace binary chunk reader (handles arbitrary paths outside project root).
        }
      }
      if (runtime?.workspace?.readBinaryFile) {
        try {
          const bytes = await runtime.workspace.readBinaryFile(file.path);
          if (bytes && bytes.byteLength > 0) {
            return { kind: "bytes", bytes };
          }
        } catch {
          // Fall through to direct URL preview if available.
        }
      }
      if (fallbackUrl) {
        return { kind: "url", url: fallbackUrl };
      }
      return null;
    };

    void loadSource()
      .then(async (source) => {
        if (cancelled || loadGenRef.current !== myGen) return;
        if (!source) {
          setPdfDoc(null);
          setLoadState("error");
          setStatusMsg(
            runtime?.artifacts?.artifactUrlForPath
              ? "PDF bytes could not be loaded."
              : "Electron artifact server bridge is not available.",
          );
          return;
        }
        if (source.kind === "url") {
          const loadingTask = pdfjs.getDocument({
            url: source.url,
            ...(unlockedPassword ? { password: unlockedPassword } : {}),
          });
          activeLoadingTaskRef.current = loadingTask;
          const doc = await loadingTask.promise;
          if (cancelled || loadGenRef.current !== myGen) {
            const staleDoc = doc as unknown as { destroy?: () => Promise<void> };
            if (typeof staleDoc.destroy === "function") {
              void staleDoc.destroy().catch(() => {});
            }
            void loadingTask.destroy().catch(() => {});
            return;
          }
          activePdfDocRef.current = doc;
          setPdfDoc(doc);
          originalNumPagesRef.current = doc.numPages;
          const pendingRestore = pendingRelocatedRestoreRef.current;
          if (pendingRestore && pendingRestore.filePath === filePathRef.current) {
            pendingRelocatedRestoreRef.current = null;
            extraSourcesRef.current = new Map(pendingRestore.extraSources);
            setActivePageIdx((cur) => Math.max(0, Math.min(cur, Math.max(0, doc.numPages - 1))));
          } else {
            pendingRelocatedRestoreRef.current = null;
            const initSnap = createInitialSnapshot(doc.numPages, {});
            setSavedBaseline(cloneSnapshot(initSnap));
            setSnapshot(initSnap);
            setUndoStack([]);
            setRedoStack([]);
          }
          setLoadState("ready");
          setPasswordError(null);
          setStatusMsg(`Page 1 of ${doc.numPages}`);
          return;
        }
        const sha256 = await sha256Hex(source.bytes);
        if (cancelled || loadGenRef.current !== myGen) return;
        await openBytesIntoViewerRef.current(source.bytes, sha256, {
          resetSnapshot: true,
          password: unlockedPassword,
        });
      })
      .catch((err) => {
        if (cancelled || loadGenRef.current !== myGen) return;
        setLoadState("error");
        setStatusMsg(err instanceof Error ? err.message : "PDF render failed");
      });

    return () => {
      cancelled = true;
      loadGenRef.current += 1;
      reloadingBaselineRef.current = false;
      const doc = activePdfDocRef.current as { destroy?: () => Promise<void> } | null;
      activePdfDocRef.current = null;
      if (doc && typeof doc.destroy === "function") {
        void doc.destroy().catch(() => {});
      }
      if (activeLoadingTaskRef.current) {
        void activeLoadingTaskRef.current.destroy().catch(() => {});
        activeLoadingTaskRef.current = null;
      }
    };
  }, [file.path, runtime, unlockedPassword]);

  // Reopen any relocated imported-PDF source bytes into live pdf.js documents so
  // inserted pages, thumbnails, and Find render immediately after remount.
  useEffect(() => {
    const entries = Array.from(extraSourcesRef.current.entries());
    if (entries.length === 0) return;
    let cancelled = false;
    const tasks: pdfjs.PDFDocumentLoadingTask[] = [];
    const openedDocs: pdfjs.PDFDocumentProxy[] = [];

    for (const [sourceId, sourceBytes] of entries) {
      if (extraPdfDocsRef.current.has(sourceId)) continue;
      const task = pdfjs.getDocument({ data: sourceBytes.slice() });
      tasks.push(task);
      void task.promise
        .then((extDoc) => {
          if (cancelled) {
            const stale = extDoc as unknown as { destroy?: () => Promise<void> };
            if (typeof stale.destroy === "function") {
              void stale.destroy().catch(() => {});
            }
            return;
          }
          openedDocs.push(extDoc);
          setExtraPdfDocs((prev) => {
            if (prev.get(sourceId) === extDoc) return prev;
            const next = new Map(prev);
            next.set(sourceId, extDoc);
            return next;
          });
        })
        .catch(() => {
          // Ignore invalid or superseded imported PDF reload.
        });
    }

    return () => {
      cancelled = true;
      for (const task of tasks) {
        void task.destroy().catch(() => {});
      }
      for (const doc of openedDocs) {
        const d = doc as unknown as { destroy?: () => Promise<void> };
        if (typeof d.destroy === "function") {
          void d.destroy().catch(() => {});
        }
      }
    };
  }, [file.path]);

  // Reset tool to select when leaving Edit mode or while a Save / baseline reload is pending.
  useEffect(() => {
    if (!editable) {
      setTool("select");
      setMoreOpen(false);
    } else if (isBusySaving) {
      setMoreOpen(false);
    }
  }, [editable, isBusySaving]);

  // Report dirty state & structural state upward to FileViewer / FileEditBar.
  const isDirty = useMemo(() => !snapshotsEqual(snapshot, savedBaseline), [snapshot, savedBaseline]);
  const isStructural = useMemo(
    () => hasStructuralPageChanges(snapshot, originalNumPagesRef.current),
    [snapshot],
  );
  useEffect(() => {
    onDirtyChange?.(isDirty, isStructural, editRevision);
  }, [isDirty, isStructural, editRevision, onDirtyChange]);

  // Preserve in-memory PDF edit snapshot across Files surface relocation or suspension.
  useEffect(() => {
    if (!surfaceId) return;
    if (editable) {
      saveRelocatedPdfViewerSnapshot(surfaceId, {
        filePath: file.path,
        snapshot: cloneSnapshot(snapshot),
        savedBaseline: cloneSnapshot(savedBaseline),
        undoStack: undoStack.map(cloneSnapshot),
        redoStack: redoStack.map(cloneSnapshot),
        editRevision,
        extraSources: Array.from(extraSourcesRef.current.entries()),
        activePageIdx,
        originalNumPages: originalNumPagesRef.current,
      });
    } else if (!isSurfacePreserving(surfaceId)) {
      clearRelocatedPdfViewerSnapshot(surfaceId);
    }
  }, [
    activePageIdx,
    editRevision,
    editable,
    file.path,
    redoStack,
    savedBaseline,
    snapshot,
    surfaceId,
    undoStack,
  ]);

  useEffect(
    () => () => {
      const sid = surfaceIdRef.current;
      if (!sid) return;
      if (isSurfacePreserving(sid)) {
        if (pendingRelocatedRestoreRef.current) {
          saveRelocatedPdfViewerSnapshot(sid, pendingRelocatedRestoreRef.current);
        } else if (editableRef.current) {
          saveRelocatedPdfViewerSnapshot(sid, {
            filePath: filePathRef.current,
            snapshot: cloneSnapshot(snapshotRef.current),
            savedBaseline: cloneSnapshot(savedBaselineRef.current),
            undoStack: undoStackRef.current.map(cloneSnapshot),
            redoStack: redoStackRef.current.map(cloneSnapshot),
            editRevision: editRevisionRef.current,
            extraSources: Array.from(extraSourcesRef.current.entries()),
            activePageIdx: activePageIdxRef.current,
            originalNumPages: originalNumPagesRef.current,
          });
        }
      } else {
        clearRelocatedPdfViewerSnapshot(sid);
      }
    },
    [],
  );

  // Register C30 save/discard/baseline bridge for useBinaryPdfEditing.
  useEffect(() => {
    if (!onRegisterBridge) return;
    onRegisterBridge({
      getBaseline: () => {
        const base = baseBytesRef.current;
        if (!base) return null;
        return {
          sha256: baseSha256Ref.current,
          sizeBytes: base.byteLength,
          ready: loadStateRef.current === "ready" && !reloadingBaselineRef.current,
        };
      },
      reloadBaseline: async (bytes: Uint8Array, sha256: string) => {
        pendingRelocatedRestoreRef.current = null;
        return openBytesIntoViewerRef.current(bytes, sha256, { resetSnapshot: true });
      },
      serializeForSave: async () => {
        const base = baseBytesRef.current;
        if (!base) return null;
        if (loadStateRef.current === "encrypted") {
          throw new Error("Unlock this password-protected PDF before saving.");
        }
        if (loadStateRef.current !== "ready" || reloadingBaselineRef.current) {
          throw new Error("PDF preview is not ready to save yet.");
        }
        const capturedRevision = editRevisionRef.current;
        const built = await applyPdfEditsToBytes(base, snapshotRef.current, {
          extraPdfSources: extraSourcesRef.current,
          password: unlockedPasswordRef.current,
          initialFormValues: initialFormValuesRef.current,
          pageViewports: pageViewportsRef.current,
        });
        return {
          ...built,
          baselineSha256: baseSha256Ref.current,
          baselineSizeBytes: base.byteLength,
          snapshotRevision: capturedRevision,
        };
      },
      commitSavedBaseline: async (
        savedBytes: Uint8Array,
        options?: PdfCommitBaselineOptions,
      ): Promise<{ loaded: boolean; reason?: string }> => {
        const hasNewerEdits = () =>
          Boolean(
            options?.preserveNewerEdits ||
              (options?.snapshotRevision !== undefined &&
                editRevisionRef.current !== options.snapshotRevision),
          );
        if (hasNewerEdits()) {
          const sha256 = options?.sha256 ?? (await sha256Hex(savedBytes));
          baseBytesRef.current = savedBytes;
          baseSha256Ref.current = sha256;
          return { loaded: true };
        }
        reloadingBaselineRef.current = true;
        canMutateRef.current = false;
        setReloadingBaseline(true);
        try {
          const sha256 = options?.sha256 ?? (await sha256Hex(savedBytes));
          baseBytesRef.current = savedBytes;
          baseSha256Ref.current = sha256;
          if (hasNewerEdits()) {
            reloadingBaselineRef.current = false;
            setReloadingBaseline(false);
            return { loaded: true };
          }
          return await openBytesIntoViewerRef.current(savedBytes, sha256, {
            resetSnapshot: true,
            expectedSnapshotRevision: options?.snapshotRevision,
          });
        } catch (err) {
          reloadingBaselineRef.current = false;
          setReloadingBaseline(false);
          return {
            loaded: false,
            reason: err instanceof Error ? err.message : "Failed to reload saved PDF.",
          };
        }
      },
      discardToBaseline: () => {
        setSnapshot(cloneSnapshot(savedBaselineRef.current));
        setUndoStack([]);
        setRedoStack([]);
        setTool("select");
      },
    });
    return () => onRegisterBridge(null);
  }, [onRegisterBridge]);

  // Register Cmd/Ctrl+F Find callback with FileViewer surface header.
  useEffect(() => {
    if (!onFindReady) return;
    onFindReady(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
    return () => onFindReady(null);
  }, [onFindReady]);

  // Live substring Find in PDF across all rendered pages!
  useEffect(() => {
    let cancelled = false;
    const q = findQuery.trim().toLowerCase();
    if (!q || !pdfDoc || loadState !== "ready") {
      setSearchHits([]);
      setCurrentHitIdx(0);
      return;
    }

    void (async () => {
      const hits: PdfSearchHit[] = [];
      for (const pageItem of snapshot.pages) {
        if (pageItem.origin === "blank") continue;
        const doc =
          pageItem.origin === "inserted" && pageItem.extraSourceId
            ? extraPdfDocs.get(pageItem.extraSourceId) ?? null
            : pdfDoc;
        if (!doc) continue;
        try {
          const page = await doc.getPage(pageItem.sourceIndex + 1);
          if (cancelled) return;
          const rot = (page.rotate + pageItem.rotationDelta) % 360;
          const vp = page.getViewport({ scale: 1, rotation: rot });
          const textContent = await page.getTextContent();
          if (cancelled) return;
          for (const rawItem of textContent.items) {
            const it = rawItem as { str?: string; transform?: number[]; width?: number; height?: number };
            const str = it.str || "";
            if (!str.toLowerCase().includes(q) || !Array.isArray(it.transform)) continue;
            const tx = pdfjs.Util.transform(vp.transform, it.transform);
            const left = Math.max(0, tx[4]);
            const height = Math.max(10, Math.hypot(tx[2], tx[3]) || it.height || 12);
            const top = Math.max(0, tx[5] - height);
            const width = Math.max(16, (it.width || str.length * 6) * vp.scale);
            hits.push({
              pageId: pageItem.id,
              leftPct: (left / Math.max(1, vp.width)) * 100,
              topPct: (top / Math.max(1, vp.height)) * 100,
              widthPct: Math.min(100, (width / Math.max(1, vp.width)) * 100),
              heightPct: Math.min(100, (height / Math.max(1, vp.height)) * 100),
            });
          }
        } catch {
          // Ignore pages with unreadable text streams.
        }
      }
      if (!cancelled) {
        setSearchHits(hits);
        setCurrentHitIdx(0);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [findQuery, pdfDoc, extraPdfDocs, snapshot.pages, loadState]);

  const bumpRevision = useCallback(() => {
    editRevisionRef.current += 1;
    setEditRevision(editRevisionRef.current);
  }, []);

  // Mutate snapshot with full Undo/Redo history (strictly locked while Save is pending).
  const pushSnapshot = useCallback(
    (mutator: (draft: PdfEditSnapshot) => void) => {
      if (!canMutateRef.current) return;
      bumpRevision();
      setSnapshot((prev) => {
        const next = cloneSnapshot(prev);
        mutator(next);
        setUndoStack((u) => [...u.slice(-29), cloneSnapshot(prev)]);
        setRedoStack([]);
        return next;
      });
    },
    [bumpRevision],
  );

  const doUndo = useCallback(() => {
    if (!canMutateRef.current) return;
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      bumpRevision();
      const target = prev[prev.length - 1];
      setRedoStack((r) => [...r, cloneSnapshot(snapshotRef.current)]);
      setSnapshot(target);
      return prev.slice(0, -1);
    });
  }, [bumpRevision]);

  const doRedo = useCallback(() => {
    if (!canMutateRef.current) return;
    setRedoStack((prev) => {
      if (prev.length === 0) return prev;
      bumpRevision();
      const target = prev[prev.length - 1];
      setUndoStack((u) => [...u, cloneSnapshot(snapshotRef.current)]);
      setSnapshot(target);
      return prev.slice(0, -1);
    });
  }, [bumpRevision]);

  // Pane-focus-scoped keyboard shortcuts (Ctrl/Cmd+Z, Ctrl/Cmd+Y, Cmd+Shift+Z, Ctrl/Cmd+F, Escape).
  // Never intercepts shortcuts directed at another mounted PDF pane or unrelated focus target.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const root = containerRef.current;
      if (!root) return;
      const target = event.target instanceof Node ? event.target : null;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const isSpecificTarget =
        target !== null &&
        target !== document &&
        target !== document.documentElement &&
        target !== document.body;
      const inThisPane = isSpecificTarget
        ? root.contains(target)
        : Boolean(active && root.contains(active));
      if (!inThisPane) return;

      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === "f") {
        event.preventDefault();
        findInputRef.current?.focus();
        findInputRef.current?.select();
        return;
      }
      if (canMutate && mod) {
        const targetEl = target instanceof HTMLElement ? target : null;
        if (
          targetEl &&
          (targetEl === findInputRef.current || targetEl.classList.contains("pdf-unlock-input"))
        ) {
          return;
        }
        const k = event.key.toLowerCase();
        if (k === "z" && !event.shiftKey && undoStack.length > 0) {
          event.preventDefault();
          doUndo();
          return;
        }
        if ((k === "y" || (k === "z" && event.shiftKey)) && redoStack.length > 0) {
          event.preventDefault();
          doRedo();
          return;
        }
      }
      if (event.key === "Escape") {
        if (moreOpen) {
          setMoreOpen(false);
          return;
        }
        if (tool !== "select") {
          setTool("select");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canMutate, undoStack.length, redoStack.length, doUndo, doRedo, moreOpen, tool]);

  const focusPaneOnPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    const el = event.target instanceof HTMLElement ? event.target : null;
    if (el?.closest("input, textarea, select, button, a, [tabindex]")) return;
    containerRef.current?.focus({ preventScroll: true });
  };

  const scrollToPage = useCallback((idx: number) => {
    const pages = snapshotRef.current.pages;
    const clamped = Math.max(0, Math.min(pages.length - 1, idx));
    setActivePageIdx(clamped);
    const id = pages[clamped]?.id;
    if (!id) return;
    pageElsRef.current.get(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const stepSearch = (delta: number) => {
    if (searchHits.length === 0) return;
    const nextIdx = (currentHitIdx + delta + searchHits.length) % searchHits.length;
    setCurrentHitIdx(nextIdx);
    const hitPageId = searchHits[nextIdx]?.pageId;
    const pIdx = snapshot.pages.findIndex((p) => p.id === hitPageId);
    if (pIdx >= 0) scrollToPage(pIdx);
  };

  // Structural page operations (@cantoo/pdf-lib)
  const movePage = (idx: number, delta: -1 | 1) => {
    if (!canMutateRef.current) return;
    const target = idx + delta;
    if (target < 0 || target >= snapshot.pages.length) return;
    pushSnapshot((draft) => {
      const [moved] = draft.pages.splice(idx, 1);
      draft.pages.splice(target, 0, moved);
    });
    setActivePageIdx(target);
  };

  const rotatePage = (idx: number) => {
    if (!canMutateRef.current) return;
    pushSnapshot((draft) => {
      const p = draft.pages[idx];
      if (!p) return;
      p.rotationDelta = (((p.rotationDelta + 90) % 360) as 0 | 90 | 180 | 270);
    });
  };

  const deletePage = (idx: number) => {
    if (!canMutateRef.current || snapshot.pages.length <= 1) return;
    const removedId = snapshot.pages[idx]?.id;
    pushSnapshot((draft) => {
      draft.pages.splice(idx, 1);
      if (removedId) {
        draft.annotations = draft.annotations.filter((a) => a.pageId !== removedId);
      }
    });
    setActivePageIdx((cur) => Math.max(0, Math.min(cur, snapshot.pages.length - 2)));
  };

  const insertBlankPage = () => {
    if (!canMutateRef.current) return;
    pushSnapshot((draft) => {
      draft.pages.splice(activePageIdx + 1, 0, {
        id: `blank-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        origin: "blank",
        sourceIndex: 0,
        rotationDelta: 0,
      });
    });
    setActivePageIdx(activePageIdx + 1);
  };

  const handleInsertPdfFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0];
    event.target.value = "";
    if (!picked || !canMutateRef.current) return;
    try {
      const bytes = new Uint8Array(await picked.arrayBuffer());
      const extTask = pdfjs.getDocument({ data: bytes.slice() });
      const extDoc = await extTask.promise;
      if (!canMutateRef.current) {
        void extTask.destroy();
        return;
      }
      const sourceId = `ext-${Date.now()}`;
      extraSourcesRef.current.set(sourceId, bytes);
      setExtraPdfDocs((prev) => new Map(prev).set(sourceId, extDoc));
      pushSnapshot((draft) => {
        const added = Array.from({ length: extDoc.numPages }, (_, i) => ({
          id: `${sourceId}-p${i}`,
          origin: "inserted" as const,
          sourceIndex: i,
          extraSourceId: sourceId,
          rotationDelta: 0 as const,
        }));
        draft.pages.splice(activePageIdx + 1, 0, ...added);
      });
    } catch {
      // Ignore invalid non-PDF files.
    }
  };

  // Annotations & Signatures
  const handleAddAnnotation = (annotation: PdfAnnotation) => {
    if (!canMutateRef.current) return;
    pushSnapshot((draft) => {
      draft.annotations.push(annotation);
    });
  };

  const textEditUndoIdRef = useRef<string | null>(null);
  const handleUpdateAnnotationText = (id: string, text: string) => {
    if (!canMutateRef.current) return;
    if (textEditUndoIdRef.current !== id) {
      textEditUndoIdRef.current = id;
      pushSnapshot((draft) => {
        draft.annotations = draft.annotations.map((a) =>
          a.id === id && (a.kind === "note" || a.kind === "text") ? { ...a, text } : a,
        );
      });
      return;
    }
    bumpRevision();
    setSnapshot((prev) => ({
      ...prev,
      annotations: prev.annotations.map((a) =>
        a.id === id && (a.kind === "note" || a.kind === "text") ? { ...a, text } : a,
      ),
    }));
  };

  const handleDeleteAnnotation = (id: string) => {
    if (!canMutateRef.current) return;
    pushSnapshot((draft) => {
      draft.annotations = draft.annotations.filter((a) => a.id !== id);
    });
  };

  const handleFormChange = (name: string, value: string | boolean) => {
    if (!canMutateRef.current) return;
    pushSnapshot((draft) => {
      draft.formValues[name] = value;
    });
  };

  const activePage = snapshot.pages[activePageIdx] ?? snapshot.pages[0] ?? null;
  const hasSignatureOnActivePage = Boolean(
    activePage &&
      snapshot.annotations.some((a) => a.pageId === activePage.id && a.kind === "signature"),
  );

  const handlePlaceSignature = (sig: SavedVisualSignature) => {
    if (!activePage || !canMutateRef.current) return;
    pushSnapshot((draft) => {
      draft.annotations.push({
        id: `sig-${Date.now()}`,
        pageId: activePage.id,
        kind: "signature",
        x: 0.56,
        y: 0.78,
        width: 0.3,
        height: 0.08,
        pngDataUrl: sig.pngDataUrl,
        label: sig.label,
      });
    });
  };

  const handleClearPageSignatures = () => {
    if (!activePage || !canMutateRef.current) return;
    pushSnapshot((draft) => {
      draft.annotations = draft.annotations.filter(
        (a) => !(a.pageId === activePage.id && a.kind === "signature"),
      );
    });
  };

  const registerPageEl = useCallback((pageId: string, el: HTMLDivElement | null) => {
    if (el) pageElsRef.current.set(pageId, el);
    else pageElsRef.current.delete(pageId);
  }, []);

  const handleViewportGeometry = useCallback((pageId: string, geom: PdfPageViewportGeometry) => {
    pageViewportsRef.current.set(pageId, geom);
  }, []);

  const signedConsentPending =
    needsSignedWriteConsent !== undefined
      ? needsSignedWriteConsent
      : Boolean(hasDigitalSignature && !sigWarningDismissed);
  const showSigWarningBanner = Boolean(
    editable && hasDigitalSignature && signedConsentPending && !suppressSigWarning,
  );

  const zoomWidthPx = ZOOM_PX[zoom];
  const pageCount = snapshot.pages.length;

  // Pre-compute per-page search hit slices
  const hitsByPage = useMemo(() => {
    const map = new Map<string, { hits: PdfSearchHit[]; offset: number }>();
    let offset = 0;
    for (const p of snapshot.pages) {
      const pageHits = searchHits.filter((h) => h.pageId === p.id);
      map.set(p.id, { hits: pageHits, offset });
      offset += pageHits.length;
    }
    return map;
  }, [searchHits, snapshot.pages]);

  return (
    <section
      ref={containerRef}
      tabIndex={-1}
      className="file-pdf-viewer pdf-editor-root"
      aria-label={`${title} PDF viewer`}
      onPointerDown={focusPaneOnPointerDown}
    >
      {/* Primary Toolbar (Read mode OR Edit mode) */}
      <div className="pdf-toolbar" role="toolbar" aria-label={editable ? "PDF editing tools" : "PDF reader controls"}>
        {editable ? (
          <>
            <div className="pdf-tb-grp">
              <button
                type="button"
                className="pdf-tb-btn"
                aria-pressed={railOpen}
                title="Toggle page thumbnails"
                onClick={() => setRailOpen((v) => !v)}
              >
                <PanelLeft size={14} aria-hidden="true" />
                <span className="pdf-tb-lbl">Pages</span>
              </button>
              <span className="pdf-tb-div" aria-hidden="true" />
              <button
                type="button"
                className="pdf-tb-btn"
                disabled={!canMutate || undoStack.length === 0}
                title="Undo (Ctrl+Z)"
                aria-label="Undo"
                onClick={doUndo}
              >
                <Undo2 size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="pdf-tb-btn"
                disabled={!canMutate || redoStack.length === 0}
                title="Redo (Ctrl+Y)"
                aria-label="Redo"
                onClick={doRedo}
              >
                <Redo2 size={14} aria-hidden="true" />
              </button>
              <span className="pdf-tb-div" aria-hidden="true" />
              <button
                type="button"
                className="pdf-tb-btn"
                disabled={!canMutate}
                aria-pressed={tool === "highlight"}
                title="Highlight region"
                onClick={() => setTool((t) => (t === "highlight" ? "select" : "highlight"))}
              >
                <Highlighter size={14} aria-hidden="true" />
                <span className="pdf-tb-lbl">Highlight</span>
              </button>
              <div className="pdf-swatches pdf-hide-narrow" role="group" aria-label="Highlight color">
                {(["yellow", "mint", "blue"] as const).map((sw) => (
                  <button
                    key={sw}
                    type="button"
                    disabled={!canMutate}
                    className={`pdf-swatch is-${sw}${swatch === sw ? " is-active" : ""}`}
                    aria-label={`${sw} highlight`}
                    onClick={() => {
                      setSwatch(sw);
                      setTool("highlight");
                    }}
                  />
                ))}
              </div>
              <button
                type="button"
                className="pdf-tb-btn"
                disabled={!canMutate}
                aria-pressed={tool === "note"}
                title="Add sticky note"
                onClick={() => setTool((t) => (t === "note" ? "select" : "note"))}
              >
                <StickyNote size={14} aria-hidden="true" />
                <span className="pdf-tb-lbl">Note</span>
              </button>
              <button
                type="button"
                className="pdf-tb-btn"
                disabled={!canMutate}
                aria-pressed={tool === "text"}
                title="Add overlay text box"
                onClick={() => setTool((t) => (t === "text" ? "select" : "text"))}
              >
                <Type size={14} aria-hidden="true" />
                <span className="pdf-tb-lbl">Text</span>
              </button>
              <button
                type="button"
                className="pdf-tb-btn"
                disabled={!canMutate}
                aria-pressed={tool === "draw"}
                title="Freehand draw"
                onClick={() => setTool((t) => (t === "draw" ? "select" : "draw"))}
              >
                <PenTool size={14} aria-hidden="true" />
                <span className="pdf-tb-lbl">Draw</span>
              </button>
              <button
                type="button"
                className="pdf-tb-btn pdf-hide-narrow"
                disabled={!canMutate}
                aria-pressed={tool === "sign"}
                title="Visual signature stamp (non-X.509)"
                onClick={() => setTool((t) => (t === "sign" ? "select" : "sign"))}
              >
                <Signature size={14} aria-hidden="true" />
                <span className="pdf-tb-lbl">Sign</span>
              </button>
              <button
                type="button"
                className="pdf-tb-btn pdf-hide-narrow"
                disabled={!canMutate}
                aria-pressed={tool === "whiteout"}
                title="Whiteout visual cover (does not strip underlying text)"
                onClick={() => setTool((t) => (t === "whiteout" ? "select" : "whiteout"))}
              >
                <Eraser size={14} aria-hidden="true" />
                <span className="pdf-tb-lbl">Whiteout</span>
              </button>
            </div>
            <div className="pdf-tb-grp">
              <div className="pdf-zoom-seg pdf-hide-narrow" role="group" aria-label="PDF zoom">
                {(["fit", "75", "100", "125"] as const).map((z) => (
                  <button
                    key={z}
                    type="button"
                    aria-pressed={zoom === z}
                    onClick={() => setZoom(z)}
                  >
                    {z === "fit" ? "Fit" : `${z}%`}
                  </button>
                ))}
              </div>
              <div className="pdf-more-wrap">
                <button
                  type="button"
                  className="pdf-tb-btn"
                  aria-label="More PDF edit tools"
                  aria-expanded={moreOpen}
                  onClick={() => setMoreOpen((v) => !v)}
                >
                  <MoreHorizontal size={14} aria-hidden="true" />
                </button>
                {moreOpen ? (
                  <div className="pdf-pop" role="menu">
                    <button
                      type="button"
                      disabled={!canMutate}
                      className={`pdf-pop-item${tool === "sign" ? " is-active" : ""}`}
                      onClick={() => { setTool("sign"); setMoreOpen(false); }}
                    >
                      <span>Sign (visual stamp)</span>
                    </button>
                    <button
                      type="button"
                      disabled={!canMutate}
                      className={`pdf-pop-item${tool === "whiteout" ? " is-active" : ""}`}
                      onClick={() => { setTool("whiteout"); setMoreOpen(false); }}
                    >
                      <span>Whiteout</span>
                    </button>
                    <div className="pdf-pop-sep" />
                    <span className="pdf-pop-lbl">Zoom</span>
                    {(["fit", "75", "100", "125"] as const).map((z) => (
                      <button
                        key={z}
                        type="button"
                        className={`pdf-pop-item${zoom === z ? " is-active" : ""}`}
                        onClick={() => { setZoom(z); setMoreOpen(false); }}
                      >
                        <span>{z === "fit" ? "Fit width" : `${z}%`}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="pdf-tb-grp">
              <button
                type="button"
                className="pdf-tb-btn"
                aria-pressed={railOpen}
                title="Toggle page thumbnails"
                onClick={() => setRailOpen((v) => !v)}
              >
                <PanelLeft size={14} aria-hidden="true" />
                <span className="pdf-tb-lbl">Pages</span>
              </button>
              <button
                type="button"
                className="pdf-tb-btn"
                disabled={activePageIdx <= 0}
                aria-label="Previous page"
                onClick={() => scrollToPage(activePageIdx - 1)}
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </button>
              <span className="pdf-nav-count">
                {pageCount > 0 ? `${activePageIdx + 1} / ${pageCount}` : statusMsg}
              </span>
              <button
                type="button"
                className="pdf-tb-btn"
                disabled={activePageIdx >= pageCount - 1}
                aria-label="Next page"
                onClick={() => scrollToPage(activePageIdx + 1)}
              >
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>

            <div className="pdf-tb-grp">
              <div className="pdf-find-wrap">
                <Search size={12} aria-hidden="true" />
                <input
                  ref={findInputRef}
                  type="search"
                  className="pdf-find-input"
                  value={findQuery}
                  onChange={(e) => setFindQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      stepSearch(e.shiftKey ? -1 : 1);
                    }
                  }}
                  placeholder="Find in PDF…"
                  aria-label="Find in PDF"
                />
                {findQuery.trim() ? (
                  <>
                    <span className="pdf-find-count">
                      {searchHits.length > 0 ? `${currentHitIdx + 1} / ${searchHits.length}` : "0 / 0"}
                    </span>
                    <button
                      type="button"
                      className="pdf-tb-btn"
                      disabled={searchHits.length === 0}
                      aria-label="Previous match"
                      onClick={() => stepSearch(-1)}
                    >
                      <ChevronUp size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="pdf-tb-btn"
                      disabled={searchHits.length === 0}
                      aria-label="Next match"
                      onClick={() => stepSearch(1)}
                    >
                      <ChevronDown size={12} aria-hidden="true" />
                    </button>
                  </>
                ) : null}
              </div>

              <div className="pdf-zoom-seg pdf-hide-narrow" role="group" aria-label="PDF zoom">
                {(["fit", "75", "100", "125"] as const).map((z) => (
                  <button
                    key={z}
                    type="button"
                    aria-pressed={zoom === z}
                    onClick={() => setZoom(z)}
                  >
                    {z === "fit" ? "Fit" : `${z}%`}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}
      </div>

      {/* Cryptographically signed PDF decision banner */}
      {showSigWarningBanner ? (
        <div className="pdf-subbar is-warn" role="status">
          <div className="pdf-subbar-left">
            <Lock size={13} aria-hidden="true" />
            <span>
              <strong>Digitally signed PDF</strong> — saving edits directly will invalidate the
              existing cryptographic signature.
            </span>
          </div>
          <div className="pdf-subbar-actions">
            {onSaveCopy ? (
              <Button size="xs" variant="primary" disabled={saving} onClick={onSaveCopy}>
                Save a copy
              </Button>
            ) : null}
            {onDismissSigWarning ? (
              <Button size="xs" variant="ghost" disabled={saving} onClick={onDismissSigWarning}>
                Edit original anyway
              </Button>
            ) : null}
            {onDiscardEdits ? (
              <Button size="xs" variant="ghost" disabled={saving} onClick={onDiscardEdits}>
                Discard
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Honest Whiteout Framing Sub-bar */}
      {editable && tool === "whiteout" ? (
        <div className="pdf-subbar" role="status">
          <div className="pdf-subbar-left">
            <Eraser size={13} aria-hidden="true" />
            <span>
              <strong>Whiteout</strong> covers visually with an opaque white box — underlying PDF
              text is not stripped (not true redaction).
            </span>
          </div>
        </div>
      ) : null}

      {/* Visual Signature Drawer */}
      {editable && tool === "sign" ? (
        <PdfSignDrawer
          activePageNumber={activePageIdx + 1}
          hasSignatureOnActivePage={hasSignatureOnActivePage}
          disabled={!canMutate}
          onPlaceSignature={handlePlaceSignature}
          onClearPageSignatures={handleClearPageSignatures}
          onClose={() => setTool("select")}
        />
      ) : null}

      {/* Main Split: Collapsible Thumbnail Rail + Continuous PDF Stage */}
      <div className="pdf-workspace">
        <aside
          className={`pdf-rail${!railOpen || loadState !== "ready" ? " is-collapsed" : ""}`}
          aria-label="PDF pages"
        >
          <div className="pdf-rail-head">
            <span className="pdf-rail-title">Pages · {pageCount}</span>
            {editable ? (
              <div className="pdf-tb-grp">
                <button
                  type="button"
                  className="pdf-tb-btn"
                  disabled={!canMutate}
                  title="Insert blank page"
                  aria-label="Insert blank page"
                  onClick={insertBlankPage}
                >
                  <Plus size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="pdf-tb-btn"
                  disabled={!canMutate}
                  title="Insert pages from another PDF"
                  onClick={() => insertFileRef.current?.click()}
                >
                  PDF
                </button>
                <input
                  ref={insertFileRef}
                  type="file"
                  accept="application/pdf,.pdf"
                  disabled={!canMutate}
                  hidden
                  onChange={(e) => void handleInsertPdfFile(e)}
                />
              </div>
            ) : null}
          </div>
          <div className="pdf-rail-list">
            {snapshot.pages.map((item, idx) => {
              const docForPage =
                item.origin === "inserted" && item.extraSourceId
                  ? extraPdfDocs.get(item.extraSourceId) ?? null
                  : pdfDoc;
              return (
                <PdfPageThumb
                  key={item.id}
                  pdfDoc={docForPage}
                  item={item}
                  displayNumber={idx + 1}
                  active={idx === activePageIdx}
                  editable={editable}
                  saving={isBusySaving}
                  canMoveUp={idx > 0}
                  canMoveDown={idx < snapshot.pages.length - 1}
                  canDelete={snapshot.pages.length > 1}
                  onSelect={() => scrollToPage(idx)}
                  onMoveUp={() => movePage(idx, -1)}
                  onMoveDown={() => movePage(idx, 1)}
                  onRotate={() => rotatePage(idx)}
                  onDelete={() => deletePage(idx)}
                />
              );
            })}
          </div>
        </aside>

        <div className="pdf-stage" ref={stageRef}>
          {loadState === "encrypted" ? (
            <div className="pdf-state-card" role="region" aria-label="Unlock encrypted PDF">
              <Lock size={22} aria-hidden="true" />
              <h3>Password-protected PDF</h3>
              <p>Enter the document password to view or edit {title}.</p>
              <form
                className="pdf-unlock-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!passwordInput) return;
                  setUnlockedPassword(passwordInput);
                }}
              >
                <input
                  type="password"
                  className="pdf-unlock-input"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder="Document password"
                  aria-label="PDF password"
                />
                <Button type="submit" size="xs" variant="primary">
                  Unlock
                </Button>
              </form>
              {passwordError ? <p role="alert">{passwordError}</p> : null}
            </div>
          ) : loadState === "ready" && snapshot.pages.length > 0 ? (
            snapshot.pages.map((item, idx) => {
              const docForPage =
                item.origin === "inserted" && item.extraSourceId
                  ? extraPdfDocs.get(item.extraSourceId) ?? null
                  : pdfDoc;
              const pageHits = hitsByPage.get(item.id) ?? { hits: [], offset: 0 };
              return (
                <PdfPageSheet
                  key={item.id}
                  pdfDoc={docForPage}
                  title={title}
                  item={item}
                  displayNumber={idx + 1}
                  zoomWidthPx={zoomWidthPx}
                  editable={editable}
                  saving={isBusySaving}
                  activeTool={tool}
                  highlightSwatch={swatch}
                  annotations={snapshot.annotations.filter((a) => a.pageId === item.id)}
                  searchHits={pageHits.hits}
                  currentHitIndex={currentHitIdx}
                  hitOffset={pageHits.offset}
                  formFieldsByName={formFieldsByName}
                  formValues={snapshot.formValues}
                  onFormChange={handleFormChange}
                  onAddAnnotation={handleAddAnnotation}
                  onUpdateAnnotationText={handleUpdateAnnotationText}
                  onDeleteAnnotation={handleDeleteAnnotation}
                  onSelectPage={() => setActivePageIdx(idx)}
                  registerPageEl={registerPageEl}
                  onViewportGeometry={handleViewportGeometry}
                />
              );
            })
          ) : (
            <div className="file-pdf-page" role="document">
              <canvas aria-label={`${title} first page`} />
              <small>{statusMsg}</small>
              {loadState === "error" && onOpenDefault ? (
                <Button size="xs" variant="secondary" onClick={() => onOpenDefault(file.path)}>
                  Open in default app
                </Button>
              ) : null}
            </div>
          )}
        </div>
      </div>

      {/* Status Footer */}
      <footer className="pdf-footer">
        <span>
          <strong>{isStructural ? "pdf.js + @cantoo/pdf-lib" : "pdf.js viewer"}</strong>
          {pageCount > 0 ? ` · ${pageCount} ${pageCount === 1 ? "page" : "pages"}` : ""}
          {formFields.length > 0 ? ` · ${formFields.length} form fields` : ""}
          {hasDigitalSignature ? " · X.509 signed" : ""}
        </span>
        <span>
          {editable
            ? isBusySaving
              ? "Edit mode · saving…"
              : isDirty
                ? isStructural
                  ? "Edit mode · structural save"
                  : "Edit mode · unsaved changes"
                : "Edit mode"
            : "Read mode"}
        </span>
      </footer>
    </section>
  );
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}
