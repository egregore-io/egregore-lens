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
  type PdfTool,
} from "./pdf/pdfDocumentModel";
import { PdfPageSheet, PdfPageThumb, type PdfSearchHit } from "./pdf/PdfPageSheet";
import { PdfSignDrawer, type SavedVisualSignature } from "./pdf/PdfSignDrawer";
import type { PdfEditorBridge } from "./pdf/useBinaryPdfEditing";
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
  file: WorkspaceFileReadResult;
  editable?: boolean;
  hasDigitalSignature?: boolean;
  sigWarningDismissed?: boolean;
  suppressSigWarning?: boolean;
  onDismissSigWarning?: () => void;
  onSaveCopy?: () => void;
  onRegisterBridge?: (bridge: PdfEditorBridge | null) => void;
  onDirtyChange?: (dirty: boolean, structural: boolean) => void;
  onDigitalSignatureDetected?: (signed: boolean) => void;
  onFindReady?: (openFind: (() => void) | null) => void;
  onOpenDefault?: (path: string) => void;
}

export function PdfFileViewer({
  file,
  editable = false,
  hasDigitalSignature = false,
  sigWarningDismissed = false,
  suppressSigWarning = false,
  onDismissSigWarning,
  onSaveCopy,
  onRegisterBridge,
  onDirtyChange,
  onDigitalSignatureDetected,
  onFindReady,
  onOpenDefault,
}: PdfFileViewerProps) {
  const runtime = useLensRuntimeOptional();
  const title = useMemo(() => fileName(file.path), [file.path]);

  const [loadState, setLoadState] = useState<"loading" | "ready" | "encrypted" | "error">("loading");
  const [statusMsg, setStatusMsg] = useState("Preparing PDF");
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [unlockedPassword, setUnlockedPassword] = useState<string | undefined>(undefined);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [pdfDoc, setPdfDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [extraPdfDocs, setExtraPdfDocs] = useState<Map<string, pdfjs.PDFDocumentProxy>>(() => new Map());
  const baseBytesRef = useRef<Uint8Array | null>(null);
  const extraSourcesRef = useRef<Map<string, Uint8Array>>(new Map());
  const initialFormValuesRef = useRef<Record<string, string | boolean>>({});
  const originalNumPagesRef = useRef(0);

  const [formFields, setFormFields] = useState<PdfFormFieldMeta[]>([]);
  const [savedBaseline, setSavedBaseline] = useState<PdfEditSnapshot>(() => createInitialSnapshot(0));
  const [snapshot, setSnapshot] = useState<PdfEditSnapshot>(() => createInitialSnapshot(0));
  const [undoStack, setUndoStack] = useState<PdfEditSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<PdfEditSnapshot[]>([]);

  const [railOpen, setRailOpen] = useState(true);
  const [activePageIdx, setActivePageIdx] = useState(0);
  const [zoom, setZoom] = useState<ZoomMode>("fit");
  const [tool, setTool] = useState<PdfTool>("select");
  const [swatch, setSwatch] = useState<HighlightSwatch>("yellow");
  const [moreOpen, setMoreOpen] = useState(false);

  const [findQuery, setFindQuery] = useState("");
  const [searchHits, setSearchHits] = useState<PdfSearchHit[]>([]);
  const [currentHitIdx, setCurrentHitIdx] = useState(0);

  const findInputRef = useRef<HTMLInputElement | null>(null);
  const insertFileRef = useRef<HTMLInputElement | null>(null);
  const pageElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const stageRef = useRef<HTMLDivElement | null>(null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const savedBaselineRef = useRef(savedBaseline);
  savedBaselineRef.current = savedBaseline;
  const unlockedPasswordRef = useRef(unlockedPassword);
  unlockedPasswordRef.current = unlockedPassword;

  const formFieldsByName = useMemo(() => {
    const map = new Map<string, PdfFormFieldMeta>();
    for (const f of formFields) map.set(f.name, f);
    return map;
  }, [formFields]);

  // Load PDF bytes (artifact server first, workspace chunked read fallback).
  useEffect(() => {
    let cancelled = false;
    let activeTask: pdfjs.PDFDocumentLoadingTask | null = null;
    setLoadState("loading");
    setStatusMsg("Loading PDF");
    setPasswordError(null);

    const loadBytes = async (): Promise<Uint8Array | null> => {
      if (runtime?.artifacts?.artifactUrlForPath) {
        try {
          const url = await runtime.artifacts.artifactUrlForPath("project", file.path);
          const resp = await fetch(url, { cache: "no-store" });
          if (resp.ok) {
            return new Uint8Array(await resp.arrayBuffer());
          }
        } catch {
          // Fall through to workspace binary chunk reader (handles arbitrary paths outside project root).
        }
      }
      if (runtime?.workspace?.readBinaryFile) {
        try {
          return await runtime.workspace.readBinaryFile(file.path);
        } catch {
          return null;
        }
      }
      return null;
    };

    void loadBytes()
      .then(async (bytes) => {
        if (cancelled) return;
        if (!bytes || bytes.byteLength === 0) {
          setPdfDoc(null);
          setLoadState("error");
          setStatusMsg(
            runtime?.artifacts?.artifactUrlForPath
              ? "PDF bytes could not be loaded."
              : "Electron artifact server bridge is not available.",
          );
          return;
        }
        baseBytesRef.current = bytes;
        const loadingTask = pdfjs.getDocument({
          data: bytes.slice(),
          ...(unlockedPassword ? { password: unlockedPassword } : {}),
        });
        activeTask = loadingTask;
        const doc = await loadingTask.promise;
        if (cancelled) {
          void loadingTask.destroy();
          return;
        }
        setPdfDoc(doc);
        originalNumPagesRef.current = doc.numPages;

        let fields: PdfFormFieldMeta[] = [];
        let signed = false;
        try {
          const meta = await inspectPdfMetadata(bytes, unlockedPassword);
          fields = meta.formFields;
          signed = meta.hasDigitalSignature;
        } catch {
          // Keep viewer functional even if pdf-lib metadata inspection declines exotic encryption.
        }
        if (cancelled) return;

        const initialForms = Object.fromEntries(fields.map((f) => [f.name, f.value]));
        initialFormValuesRef.current = initialForms;
        setFormFields(fields);
        onDigitalSignatureDetected?.(signed);

        const initSnap = createInitialSnapshot(doc.numPages, initialForms);
        setSavedBaseline(cloneSnapshot(initSnap));
        setSnapshot(initSnap);
        setUndoStack([]);
        setRedoStack([]);
        setActivePageIdx(0);
        setLoadState("ready");
        setStatusMsg(`Page 1 of ${doc.numPages}`);
      })
      .catch((err) => {
        if (cancelled) return;
        const name = (err as { name?: string })?.name;
        if (name === "PasswordException") {
          setLoadState("encrypted");
          setStatusMsg("Password-protected PDF");
          if (unlockedPassword) setPasswordError("Incorrect password — try again.");
          return;
        }
        setLoadState("error");
        setStatusMsg(err instanceof Error ? err.message : "PDF render failed");
      });

    return () => {
      cancelled = true;
      if (activeTask) void activeTask.destroy();
    };
  }, [file.path, runtime, unlockedPassword, reloadNonce, onDigitalSignatureDetected]);

  // Reset tool to select when leaving Edit mode.
  useEffect(() => {
    if (!editable) {
      setTool("select");
      setMoreOpen(false);
    }
  }, [editable]);

  // Report dirty state & structural state upward to FileViewer / FileEditBar.
  const isDirty = useMemo(() => !snapshotsEqual(snapshot, savedBaseline), [snapshot, savedBaseline]);
  const isStructural = useMemo(
    () => hasStructuralPageChanges(snapshot, originalNumPagesRef.current),
    [snapshot],
  );
  useEffect(() => {
    onDirtyChange?.(isDirty, isStructural);
  }, [isDirty, isStructural, onDirtyChange]);

  // Register C30 save/discard bridge for useBinaryPdfEditing.
  useEffect(() => {
    if (!onRegisterBridge) return;
    onRegisterBridge({
      serializeForSave: async () => {
        const base = baseBytesRef.current;
        if (!base) return null;
        return applyPdfEditsToBytes(base, snapshotRef.current, {
          extraPdfSources: extraSourcesRef.current,
          password: unlockedPasswordRef.current,
          initialFormValues: initialFormValuesRef.current,
        });
      },
      commitSavedBaseline: (savedBytes: Uint8Array) => {
        baseBytesRef.current = savedBytes;
        const nextBase = cloneSnapshot(snapshotRef.current);
        setSavedBaseline(nextBase);
        setUndoStack([]);
        setRedoStack([]);
        setReloadNonce((n) => n + 1);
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

  // Mutate snapshot with full Undo/Redo history.
  const pushSnapshot = useCallback((mutator: (draft: PdfEditSnapshot) => void) => {
    setSnapshot((prev) => {
      const next = cloneSnapshot(prev);
      mutator(next);
      setUndoStack((u) => [...u.slice(-29), cloneSnapshot(prev)]);
      setRedoStack([]);
      return next;
    });
  }, []);

  const doUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const target = prev[prev.length - 1];
      setRedoStack((r) => [...r, cloneSnapshot(snapshotRef.current)]);
      setSnapshot(target);
      return prev.slice(0, -1);
    });
  }, []);

  const doRedo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev;
      const target = prev[prev.length - 1];
      setUndoStack((u) => [...u, cloneSnapshot(snapshotRef.current)]);
      setSnapshot(target);
      return prev.slice(0, -1);
    });
  }, []);

  // Global keyboard shortcuts (Ctrl/Cmd+Z, Ctrl/Cmd+Y, Cmd+Shift+Z, Ctrl/Cmd+F, Escape).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === "f") {
        event.preventDefault();
        findInputRef.current?.focus();
        findInputRef.current?.select();
        return;
      }
      if (editable && mod) {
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
  }, [editable, undoStack.length, redoStack.length, doUndo, doRedo, moreOpen, tool]);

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
    const target = idx + delta;
    if (target < 0 || target >= snapshot.pages.length) return;
    pushSnapshot((draft) => {
      const [moved] = draft.pages.splice(idx, 1);
      draft.pages.splice(target, 0, moved);
    });
    setActivePageIdx(target);
  };

  const rotatePage = (idx: number) => {
    pushSnapshot((draft) => {
      const p = draft.pages[idx];
      if (!p) return;
      p.rotationDelta = (((p.rotationDelta + 90) % 360) as 0 | 90 | 180 | 270);
    });
  };

  const deletePage = (idx: number) => {
    if (snapshot.pages.length <= 1) return;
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
    if (!picked) return;
    try {
      const bytes = new Uint8Array(await picked.arrayBuffer());
      const extDoc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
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
  const handleAddAnnotation = (ann: PdfAnnotation) => {
    pushSnapshot((draft) => {
      draft.annotations.push(ann);
    });
  };

  const textEditUndoIdRef = useRef<string | null>(null);
  const handleUpdateAnnotationText = (id: string, text: string) => {
    if (textEditUndoIdRef.current !== id) {
      textEditUndoIdRef.current = id;
      pushSnapshot((draft) => {
        draft.annotations = draft.annotations.map((a) =>
          a.id === id && (a.kind === "note" || a.kind === "text") ? { ...a, text } : a,
        );
      });
      return;
    }
    setSnapshot((prev) => ({
      ...prev,
      annotations: prev.annotations.map((a) =>
        a.id === id && (a.kind === "note" || a.kind === "text") ? { ...a, text } : a,
      ),
    }));
  };

  const handleDeleteAnnotation = (id: string) => {
    pushSnapshot((draft) => {
      draft.annotations = draft.annotations.filter((a) => a.id !== id);
    });
  };

  const handleFormChange = (name: string, value: string | boolean) => {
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
    if (!activePage) return;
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
    if (!activePage) return;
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

  const showSigWarningBanner = Boolean(
    editable && hasDigitalSignature && !sigWarningDismissed && !suppressSigWarning,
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
    <section className="file-pdf-viewer pdf-editor-root" aria-label={`${title} PDF viewer`}>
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
                disabled={undoStack.length === 0}
                title="Undo (Ctrl+Z)"
                aria-label="Undo"
                onClick={doUndo}
              >
                <Undo2 size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="pdf-tb-btn"
                disabled={redoStack.length === 0}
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
                      className={`pdf-pop-item${tool === "sign" ? " is-active" : ""}`}
                      onClick={() => { setTool("sign"); setMoreOpen(false); }}
                    >
                      <span>Sign (visual stamp)</span>
                    </button>
                    <button
                      type="button"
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

      {/* Cryptographically signed PDF warning (strictly below FileEditBar Confirm/Leave priority!) */}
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
              <Button size="xs" variant="primary" onClick={onSaveCopy}>
                Save a copy
              </Button>
            ) : null}
            {onDismissSigWarning ? (
              <Button size="xs" variant="ghost" onClick={onDismissSigWarning}>
                Edit original anyway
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
                  title="Insert blank page"
                  aria-label="Insert blank page"
                  onClick={insertBlankPage}
                >
                  <Plus size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="pdf-tb-btn"
                  title="Insert pages from another PDF"
                  onClick={() => insertFileRef.current?.click()}
                >
                  PDF
                </button>
                <input
                  ref={insertFileRef}
                  type="file"
                  accept="application/pdf,.pdf"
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
            ? isDirty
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
