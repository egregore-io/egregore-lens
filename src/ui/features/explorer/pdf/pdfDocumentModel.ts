import {
  PDFArray,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFName,
  PDFNumber,
  PDFOptionList,
  PDFRadioGroup,
  PDFRef,
  PDFSignature,
  PDFString,
  PDFTextField,
  StandardFonts,
  degrees,
  rgb as pdfRgb,
  type PDFPage,
} from "@cantoo/pdf-lib";
import type {
  ReviewSuggestion,
  ReviewSuggestionRect,
  ReviewSuggestionStatus,
} from "@/runtime/types/reviews";
import {
  loadPdfForEditWithEncryptionPreservation,
  savePdfWithEncryptionPreservation,
} from "./pdfEncryption";

export type PdfTool =
  | "select"
  | "highlight"
  | "note"
  /** Only words. */
  | "words"
  /** An area anywhere, for a comment with its picture. */
  | "area"
  | "text"
  | "draw"
  | "sign"
  | "whiteout";

export type HighlightSwatch = "yellow" | "mint" | "blue";

export interface PdfPageItem {
  /** Stable unique ID for React keys & per-page annotation association. */
  id: string;
  /** "source" = page from original PDF; "inserted" = page from merged PDF; "blank" = added blank page. */
  origin: "source" | "inserted" | "blank";
  /** 0-based page index in the origin PDF (ignored when origin === "blank"). */
  sourceIndex: number;
  /** Key into extraPdfSources when origin === "inserted". */
  extraSourceId?: string;
  /** Additional clockwise rotation in degrees (0 | 90 | 180 | 270). */
  rotationDelta: 0 | 90 | 180 | 270;
}

export interface PdfPoint {
  /** Normalized 0..1 relative to displayed page width/height (top-left origin). */
  x: number;
  y: number;
}

export type PdfAnnotation =
  | {
      id: string;
      pageId: string;
      kind: "highlight";
      x: number;
      y: number;
      width: number;
      height: number;
      swatch: HighlightSwatch;
      suggestionId?: string;
    }
  | {
      id: string;
      pageId: string;
      kind: "note";
      x: number;
      y: number;
      text: string;
      suggestionId?: string;
    }
  | {
      id: string;
      pageId: string;
      kind: "text";
      x: number;
      y: number;
      width: number;
      height: number;
      text: string;
      fontSize: number;
      suggestionId?: string;
    }
  | {
      id: string;
      pageId: string;
      kind: "draw";
      points: PdfPoint[];
      strokeWidth: number;
      suggestionId?: string;
    }
  | {
      id: string;
      pageId: string;
      kind: "whiteout";
      x: number;
      y: number;
      width: number;
      height: number;
      suggestionId?: string;
    }
  | {
      id: string;
      pageId: string;
      kind: "signature";
      x: number;
      y: number;
      width: number;
      height: number;
      pngDataUrl: string;
      label: string;
      suggestionId?: string;
    };

export interface PdfFormFieldMeta {
  name: string;
  kind: "text" | "checkbox" | "dropdown" | "radio";
  value: string | boolean;
  options?: string[];
  readOnly: boolean;
}

export interface PdfEditSnapshot {
  pages: PdfPageItem[];
  annotations: PdfAnnotation[];
  formValues: Record<string, string | boolean>;
  acceptedSuggestionIds?: string[];
  rejectedSuggestionIds?: string[];
  suggestionStates?: Record<string, ReviewSuggestionStatus>;
}

export type PdfUndoEntryKind = "manual" | "ai_accept" | "ai_reject" | "restore";

export interface PdfUndoSuggestionChange {
  id: string;
  prevStatus: ReviewSuggestionStatus;
  nextStatus: ReviewSuggestionStatus;
}

export interface PdfUndoEntry {
  snapshot: PdfEditSnapshot;
  label: string;
  kind: PdfUndoEntryKind;
  suggestionChange?: PdfUndoSuggestionChange;
}

export const HIGHLIGHT_RGB: Record<HighlightSwatch, [number, number, number]> = {
  yellow: [0.98, 0.82, 0.2],
  mint: [0.22, 0.82, 0.58],
  blue: [0.35, 0.64, 0.98],
};

export function createInitialSnapshot(
  numPages: number,
  initialFormValues: Record<string, string | boolean> = {},
): PdfEditSnapshot {
  const pages: PdfPageItem[] = [];
  for (let i = 0; i < numPages; i += 1) {
    pages.push({
      id: `src-${i}`,
      origin: "source",
      sourceIndex: i,
      rotationDelta: 0,
    });
  }
  return {
    pages,
    annotations: [],
    formValues: { ...initialFormValues },
    suggestionStates: {},
  };
}

export function cloneSnapshot(snapshot: PdfEditSnapshot): PdfEditSnapshot {
  return {
    pages: snapshot.pages.map((p) => ({ ...p })),
    annotations: snapshot.annotations.map((a) =>
      a.kind === "draw"
        ? { ...a, points: a.points.map((pt) => ({ ...pt })) }
        : { ...a },
    ),
    formValues: { ...snapshot.formValues },
    ...(snapshot.suggestionStates
      ? { suggestionStates: { ...snapshot.suggestionStates } }
      : {}),
    ...(snapshot.acceptedSuggestionIds
      ? { acceptedSuggestionIds: [...snapshot.acceptedSuggestionIds] }
      : {}),
    ...(snapshot.rejectedSuggestionIds
      ? { rejectedSuggestionIds: [...snapshot.rejectedSuggestionIds] }
      : {}),
  };
}

export function hasStructuralPageChanges(
  snapshot: PdfEditSnapshot,
  originalNumPages: number,
): boolean {
  if (snapshot.pages.length !== originalNumPages) return true;
  for (let i = 0; i < snapshot.pages.length; i += 1) {
    const p = snapshot.pages[i];
    if (p.origin !== "source" || p.sourceIndex !== i || p.rotationDelta !== 0) {
      return true;
    }
  }
  return false;
}

function normalizeSnapshotForCompare(snapshot: PdfEditSnapshot): PdfEditSnapshot {
  return {
    pages: snapshot.pages,
    annotations: snapshot.annotations,
    formValues: snapshot.formValues,
    suggestionStates: snapshot.suggestionStates ?? {},
    ...(snapshot.acceptedSuggestionIds?.length
      ? { acceptedSuggestionIds: snapshot.acceptedSuggestionIds }
      : {}),
    ...(snapshot.rejectedSuggestionIds?.length
      ? { rejectedSuggestionIds: snapshot.rejectedSuggestionIds }
      : {}),
  };
}

export function snapshotsEqual(a: PdfEditSnapshot, b: PdfEditSnapshot): boolean {
  return (
    JSON.stringify(normalizeSnapshotForCompare(a)) ===
    JSON.stringify(normalizeSnapshotForCompare(b))
  );
}

/**
 * Compare only the fields serialized by `applyPdfEditsToBytes` (`pages`, `annotations`,
 * `formValues`) so rejecting a suggestion without accepting/editing does not mark binary PDF bytes dirty.
 */
export function hasBinaryPdfSnapshotChanges(
  a: PdfEditSnapshot,
  b: PdfEditSnapshot,
): boolean {
  return (
    JSON.stringify({
      pages: a.pages,
      annotations: a.annotations,
      formValues: a.formValues,
    }) !==
    JSON.stringify({
      pages: b.pages,
      annotations: b.annotations,
      formValues: b.formValues,
    })
  );
}

const DEFAULT_SUGGESTION_RECT: ReviewSuggestionRect = {
  x: 0.08,
  y: 0.08,
  width: 0.52,
  height: 0.05,
};

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function normalizeSuggestionRect(
  rect: ReviewSuggestionRect | null | undefined,
  fallback: ReviewSuggestionRect = DEFAULT_SUGGESTION_RECT,
): ReviewSuggestionRect {
  const src = rect ?? fallback;
  const x = clampUnit(src.x);
  const y = clampUnit(src.y);
  const width = Math.max(0.02, Math.min(1 - x, Number.isFinite(src.width) ? src.width : fallback.width));
  const height = Math.max(0.02, Math.min(1 - y, Number.isFinite(src.height) ? src.height : fallback.height));
  return { x, y, width, height };
}

function resolveHighlightSwatch(payload: Record<string, unknown> | undefined): HighlightSwatch {
  const raw = payload?.swatch ?? payload?.color;
  if (raw === "mint" || raw === "blue" || raw === "yellow") return raw;
  return "yellow";
}

function resolveFontSize(payload: Record<string, unknown> | undefined): number {
  const raw = payload?.fontSize ?? payload?.font_size;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(8, Math.min(36, raw));
  }
  return 12;
}

/**
 * Convert an accepted `ReviewSuggestion` into concrete `PdfAnnotation[]` entries
 * tagged with `suggestionId` so Undo removes them cleanly.
 * Note: pending and rejected suggestions are never converted or serialized into PDF bytes.
 */
export function suggestionToPdfAnnotations(
  suggestion: ReviewSuggestion,
  pageId: string,
): PdfAnnotation[] {
  const r = normalizeSuggestionRect(suggestion.rect);
  const fontSize = resolveFontSize(suggestion.payload);

  switch (suggestion.kind) {
    case "text_replace": {
      const out: PdfAnnotation[] = [
        {
          id: `sug-${suggestion.id}-wo`,
          pageId,
          kind: "whiteout",
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
          suggestionId: suggestion.id,
        },
      ];
      if (suggestion.after_text.length > 0) {
        out.push({
          id: `sug-${suggestion.id}-txt`,
          pageId,
          kind: "text",
          x: r.x,
          y: r.y,
          width: Math.max(0.16, Math.min(1 - r.x, r.width)),
          height: Math.max(0.035, r.height),
          text: suggestion.after_text,
          fontSize,
          suggestionId: suggestion.id,
        });
      }
      return out;
    }
    case "text_insert": {
      const text = suggestion.after_text || suggestion.summary;
      if (!text) return [];
      return [
        {
          id: `sug-${suggestion.id}-txt`,
          pageId,
          kind: "text",
          x: r.x,
          y: r.y,
          width: Math.max(0.18, Math.min(1 - r.x, r.width)),
          height: Math.max(0.04, r.height),
          text,
          fontSize,
          suggestionId: suggestion.id,
        },
      ];
    }
    case "highlight":
      return [
        {
          id: `sug-${suggestion.id}-hl`,
          pageId,
          kind: "highlight",
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
          swatch: resolveHighlightSwatch(suggestion.payload),
          suggestionId: suggestion.id,
        },
      ];
    case "whiteout":
      return [
        {
          id: `sug-${suggestion.id}-wo`,
          pageId,
          kind: "whiteout",
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
          suggestionId: suggestion.id,
        },
      ];
    case "note": {
      const text = suggestion.after_text || suggestion.summary;
      if (!text) return [];
      return [
        {
          id: `sug-${suggestion.id}-note`,
          pageId,
          kind: "note",
          x: Math.min(0.74, r.x),
          y: Math.min(0.86, r.y),
          text,
          suggestionId: suggestion.id,
        },
      ];
    }
    case "form_value":
    case "pdf_patch":
    default:
      return [];
  }
}

export function suggestionToFormValueUpdate(
  suggestion: ReviewSuggestion,
): { fieldName: string; fieldValue: string | boolean } | null {
  if (suggestion.kind !== "form_value") return null;
  const payload = suggestion.payload ?? {};
  const rawName =
    typeof payload.fieldName === "string"
      ? payload.fieldName
      : typeof payload.field_name === "string"
        ? payload.field_name
        : typeof payload.name === "string"
          ? payload.name
          : suggestion.anchor_key;
  const fieldName = rawName.trim();
  if (!fieldName) return null;
  const rawValue =
    typeof payload.fieldValue === "string" || typeof payload.fieldValue === "boolean"
      ? payload.fieldValue
      : typeof payload.value === "string" || typeof payload.value === "boolean"
        ? payload.value
        : suggestion.after_text;
  return { fieldName, fieldValue: rawValue };
}

function setSuggestionStateOnDraft(
  draft: PdfEditSnapshot,
  suggestionId: string,
  status: ReviewSuggestionStatus,
): void {
  const states: Record<string, ReviewSuggestionStatus> = {
    ...(draft.suggestionStates ?? {}),
  };
  if (status === "pending") {
    delete states[suggestionId];
  } else {
    states[suggestionId] = status;
  }
  draft.suggestionStates = states;

  const accepted = new Set(
    (draft.acceptedSuggestionIds ?? []).filter((id) => id !== suggestionId),
  );
  const rejected = new Set(
    (draft.rejectedSuggestionIds ?? []).filter((id) => id !== suggestionId),
  );
  if (status === "accepted") accepted.add(suggestionId);
  if (status === "rejected") rejected.add(suggestionId);

  if (accepted.size > 0 || draft.acceptedSuggestionIds !== undefined) {
    draft.acceptedSuggestionIds = [...accepted];
  }
  if (rejected.size > 0 || draft.rejectedSuggestionIds !== undefined) {
    draft.rejectedSuggestionIds = [...rejected];
  }
}

/**
 * Accept a tracked `ReviewSuggestion` into a cloned `PdfEditSnapshot`:
 * adds its concrete annotations / AcroForm update and records `status = "accepted"`.
 */
export function applySuggestionToSnapshot(
  snapshot: PdfEditSnapshot,
  suggestion: ReviewSuggestion,
  pageId: string,
): PdfEditSnapshot {
  const next = cloneSnapshot(snapshot);
  next.annotations = next.annotations.filter((a) => a.suggestionId !== suggestion.id);
  const generated = suggestionToPdfAnnotations(suggestion, pageId);
  if (generated.length > 0) {
    next.annotations.push(...generated);
  }
  const formUpdate = suggestionToFormValueUpdate(suggestion);
  if (formUpdate) {
    next.formValues[formUpdate.fieldName] = formUpdate.fieldValue;
  }
  setSuggestionStateOnDraft(next, suggestion.id, "accepted");
  return next;
}

/**
 * Reject a tracked `ReviewSuggestion` in a cloned `PdfEditSnapshot`:
 * strips any annotations tagged with `suggestionId` and records `status = "rejected"`.
 */
export function rejectSuggestionInSnapshot(
  snapshot: PdfEditSnapshot,
  suggestionId: string,
): PdfEditSnapshot {
  const next = cloneSnapshot(snapshot);
  next.annotations = next.annotations.filter((a) => a.suggestionId !== suggestionId);
  setSuggestionStateOnDraft(next, suggestionId, "rejected");
  return next;
}

/**
 * Revert a suggestion in a cloned `PdfEditSnapshot` (e.g., on Undo) back to `prevStatus`.
 */
export function revertSuggestionInSnapshot(
  snapshot: PdfEditSnapshot,
  suggestionId: string,
  prevStatus: ReviewSuggestionStatus = "pending",
): PdfEditSnapshot {
  const next = cloneSnapshot(snapshot);
  next.annotations = next.annotations.filter((a) => a.suggestionId !== suggestionId);
  setSuggestionStateOnDraft(next, suggestionId, prevStatus);
  return next;
}

/**
 * Fast byte-level + dictionary check for real X.509 / PAdES cryptographic PDF signatures.
 * Never triggers on ordinary unsigned PDFs or visual PNG signature stamps.
 */
export function detectDigitalSignatureBytes(bytes: Uint8Array): boolean {
  const sample = new TextDecoder("latin1").decode(bytes);
  if (!sample.includes("/ByteRange")) return false;
  return (
    sample.includes("/Type /Sig") ||
    sample.includes("/Type/Sig") ||
    sample.includes("/SubFilter /adbe.pkcs7") ||
    sample.includes("/SubFilter/adbe.pkcs7") ||
    sample.includes("/SubFilter /ETSI.CAdES") ||
    sample.includes("/SubFilter/ETSI.CAdES") ||
    sample.includes("/FT /Sig") ||
    sample.includes("/FT/Sig")
  );
}

export async function detectPdfEncrypted(bytes: Uint8Array): Promise<boolean> {
  try {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    return doc.isEncrypted;
  } catch {
    return false;
  }
}

export async function inspectPdfMetadata(
  bytes: Uint8Array,
  password?: string,
): Promise<{
  pageCount: number;
  hasDigitalSignature: boolean;
  isEncrypted: boolean;
  formFields: PdfFormFieldMeta[];
}> {
  let hasDigitalSignature = detectDigitalSignatureBytes(bytes);
  const doc = await PDFDocument.load(bytes, {
    ignoreEncryption: !password,
    ...(password ? { password } : {}),
  });
  // `@cantoo/pdf-lib` clears `doc.isEncrypted` when decrypted with a password; probe raw bytes too.
  const isEncrypted = doc.isEncrypted || (password ? await detectPdfEncrypted(bytes) : false);
  const formFields: PdfFormFieldMeta[] = [];
  try {
    const form = doc.getForm();
    for (const field of form.getFields()) {
      const name = field.getName();
      if (field instanceof PDFSignature) {
        hasDigitalSignature = true;
        continue;
      }
      const readOnly = field.isReadOnly();
      if (field instanceof PDFTextField) {
        formFields.push({
          name,
          kind: "text",
          value: field.getText() ?? "",
          readOnly,
        });
      } else if (field instanceof PDFCheckBox) {
        formFields.push({
          name,
          kind: "checkbox",
          value: field.isChecked(),
          readOnly,
        });
      } else if (field instanceof PDFDropdown) {
        const selected = field.getSelected();
        formFields.push({
          name,
          kind: "dropdown",
          value: selected[0] ?? "",
          options: field.getOptions(),
          readOnly,
        });
      } else if (field instanceof PDFOptionList) {
        const selected = field.getSelected();
        formFields.push({
          name,
          kind: "dropdown",
          value: selected[0] ?? "",
          options: field.getOptions(),
          readOnly,
        });
      } else if (field instanceof PDFRadioGroup) {
        formFields.push({
          name,
          kind: "radio",
          value: field.getSelected() ?? "",
          options: field.getOptions(),
          readOnly,
        });
      }
    }
  } catch {
    // PDF has no AcroForm dictionary; treat as zero interactive fields.
  }
  return {
    pageCount: doc.getPageCount(),
    hasDigitalSignature,
    isEncrypted,
    formFields,
  };
}

function dataUrlToUint8Array(dataUrl: string): Uint8Array | null {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const b64 = dataUrl.slice(comma + 1);
  try {
    const raw = atob(b64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      out[i] = raw.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export interface PdfPageViewportGeometry {
  /** Visible PDF user-space box [x0, y0, x1, y1] (CropBox intersected with MediaBox). */
  viewBox: [number, number, number, number];
  /** Effective clockwise display rotation in degrees (0 | 90 | 180 | 270). */
  rotation: 0 | 90 | 180 | 270;
  /** Viewport width in PDF points at scale = 1. */
  width: number;
  /** Viewport height in PDF points at scale = 1. */
  height: number;
  /** PDF.js PageViewport 2D affine matrix [a, b, c, d, e, f] mapping PDF user space -> viewport space at scale = 1. */
  transform: [number, number, number, number, number, number];
}

export function normalizePageRotation(angle: number): 0 | 90 | 180 | 270 {
  const normalized = ((Math.round(angle / 90) * 90) % 360 + 360) % 360;
  if (normalized === 90 || normalized === 180 || normalized === 270) return normalized;
  return 0;
}

/**
 * Compute the exact PDF.js PageViewport transform at scale = 1 for a given visible viewBox and rotation.
 * Matches pdfjs-dist `PageViewport` constructor (rotation 0 | 90 | 180 | 270, dontFlip = false).
 */
export function buildPageViewportGeometry(
  viewBox: [number, number, number, number],
  rotationAngle: number,
): PdfPageViewportGeometry {
  const [x0, y0, x1, y1] = viewBox;
  const rotation = normalizePageRotation(rotationAngle);
  const centerX = (x0 + x1) / 2;
  const centerY = (y0 + y1) / 2;

  let rotateA: number;
  let rotateB: number;
  let rotateC: number;
  let rotateD: number;
  switch (rotation) {
    case 90:
      rotateA = 0;
      rotateB = 1;
      rotateC = 1;
      rotateD = 0;
      break;
    case 180:
      rotateA = -1;
      rotateB = 0;
      rotateC = 0;
      rotateD = 1;
      break;
    case 270:
      rotateA = 0;
      rotateB = -1;
      rotateC = -1;
      rotateD = 0;
      break;
    default:
      rotateA = 1;
      rotateB = 0;
      rotateC = 0;
      rotateD = -1;
      break;
  }

  let offsetCanvasX: number;
  let offsetCanvasY: number;
  let width: number;
  let height: number;
  if (rotateA === 0) {
    offsetCanvasX = Math.abs(centerY - y0);
    offsetCanvasY = Math.abs(centerX - x0);
    width = Math.max(1, y1 - y0);
    height = Math.max(1, x1 - x0);
  } else {
    offsetCanvasX = Math.abs(centerX - x0);
    offsetCanvasY = Math.abs(centerY - y0);
    width = Math.max(1, x1 - x0);
    height = Math.max(1, y1 - y0);
  }

  const e = offsetCanvasX - rotateA * centerX - rotateC * centerY;
  const f = offsetCanvasY - rotateB * centerX - rotateD * centerY;
  return {
    viewBox: [x0, y0, x1, y1],
    rotation,
    width,
    height,
    transform: [rotateA, rotateB, rotateC, rotateD, e, f],
  };
}

/**
 * Derive PDF.js-identical viewport geometry directly from a PDFPage's MediaBox, CropBox, and Rotation.
 */
export function getPageViewportGeometry(page: PDFPage): PdfPageViewportGeometry {
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  const mx0 = media.x;
  const my0 = media.y;
  const mx1 = media.x + media.width;
  const my1 = media.y + media.height;
  const ix0 = Math.max(mx0, crop.x);
  const iy0 = Math.max(my0, crop.y);
  const ix1 = Math.min(mx1, crop.x + crop.width);
  const iy1 = Math.min(my1, crop.y + crop.height);
  const viewBox: [number, number, number, number] =
    ix1 > ix0 && iy1 > iy0 ? [ix0, iy0, ix1, iy1] : [mx0, my0, mx1, my1];
  return buildPageViewportGeometry(viewBox, page.getRotation().angle);
}

/**
 * Invert the 2D affine PDF.js PageViewport transform from viewport space (top-left origin, scale = 1)
 * back into PDF user space.
 */
export function viewportPointToPdfPoint(
  geom: PdfPageViewportGeometry,
  vx: number,
  vy: number,
): { x: number; y: number } {
  const [a, b, c, d, e, f] = geom.transform;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-12) {
    return { x: geom.viewBox[0] + vx, y: geom.viewBox[3] - vy };
  }
  const dx = vx - e;
  const dy = vy - f;
  return {
    x: (d * dx - c * dy) / det,
    y: (-b * dx + a * dy) / det,
  };
}

export function viewportNormToPdfPoint(
  geom: PdfPageViewportGeometry,
  nx: number,
  ny: number,
): { x: number; y: number } {
  return viewportPointToPdfPoint(geom, nx * geom.width, ny * geom.height);
}

export function viewportNormRectToPdfRect(
  geom: PdfPageViewportGeometry,
  nx: number,
  ny: number,
  nw: number,
  nh: number,
  minViewportW = 0,
  minViewportH = 0,
): { x: number; y: number; width: number; height: number } {
  const vx = nx * geom.width;
  const vy = ny * geom.height;
  const vw = Math.max(minViewportW, nw * geom.width);
  const vh = Math.max(minViewportH, nh * geom.height);
  const p1 = viewportPointToPdfPoint(geom, vx, vy);
  const p2 = viewportPointToPdfPoint(geom, vx + vw, vy + vh);
  return {
    x: Math.min(p1.x, p2.x),
    y: Math.min(p1.y, p2.y),
    width: Math.abs(p2.x - p1.x),
    height: Math.abs(p2.y - p1.y),
  };
}

function addStickyNoteAnnotation(
  doc: PDFDocument,
  page: PDFPage,
  rect: [number, number, number, number],
  text: string,
): void {
  const annotDict = doc.context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of("Text"),
    Rect: rect,
    Contents: PDFString.of(text),
    T: PDFString.of("Egregore Lens"),
    Name: PDFName.of("Comment"),
    C: [0.96, 0.72, 0.18],
    Open: false,
  });
  const annotRef = doc.context.register(annotDict);
  const existing = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
  if (existing) {
    existing.push(annotRef);
  } else {
    page.node.set(PDFName.of("Annots"), doc.context.obj([annotRef]));
  }
}

function materializeInheritedPageAttributes(pages: PDFPage[]): void {
  const inheritable = [
    PDFName.MediaBox,
    PDFName.CropBox,
    PDFName.Resources,
    PDFName.Rotate,
  ];
  for (const page of pages) {
    for (const key of inheritable) {
      if (!page.node.has(key)) {
        const inherited = page.node.getInheritableAttribute(key);
        if (inherited) {
          page.node.set(key, inherited);
        }
      }
    }
  }
}

function pruneAcroFormFieldsForDeletedPages(
  doc: PDFDocument,
  deletedPages: PDFPage[],
): void {
  if (deletedPages.length === 0) return;
  const acroFormDict = doc.catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict);
  if (!acroFormDict) return;
  const fields = acroFormDict.lookupMaybe(PDFName.of("Fields"), PDFArray);
  if (!fields) return;

  const deletedPageRefs = new Set<PDFRef>(deletedPages.map((p) => p.ref));
  const deletedAnnotRefs = new Set<PDFRef>();
  for (const page of deletedPages) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i += 1) {
      const ref = annots.get(i);
      if (ref instanceof PDFRef) deletedAnnotRefs.add(ref);
    }
  }

  const isDeletedWidget = (ref: PDFRef | undefined, dict: PDFDict): boolean => {
    if (ref && deletedAnnotRefs.has(ref)) return true;
    const pRef = dict.get(PDFName.of("P"));
    if (pRef instanceof PDFRef && deletedPageRefs.has(pRef)) return true;
    return false;
  };

  const pruneFieldArray = (arr: PDFArray): void => {
    for (let i = arr.size() - 1; i >= 0; i -= 1) {
      const entry = arr.get(i);
      const ref = entry instanceof PDFRef ? entry : undefined;
      const dict = doc.context.lookupMaybe(entry, PDFDict);
      if (!dict) continue;
      const kids = dict.lookupMaybe(PDFName.of("Kids"), PDFArray);
      if (kids) {
        pruneFieldArray(kids);
        if (kids.size() === 0) {
          arr.remove(i);
        }
      } else if (isDeletedWidget(ref, dict)) {
        arr.remove(i);
      }
    }
  };

  pruneFieldArray(fields);
}

function wrapLines(text: string, maxChars: number): string[] {
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) {
      out.push("");
      continue;
    }
    let remaining = rawLine;
    while (remaining.length > maxChars) {
      let cut = remaining.lastIndexOf(" ", maxChars);
      if (cut < Math.floor(maxChars * 0.4)) cut = maxChars;
      out.push(remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
    if (remaining) out.push(remaining);
  }
  return out;
}

/**
 * Apply all user edits (page reorder/rotate/delete/insert, AcroForm values, highlights,
 * sticky notes, text overlays, freehand ink, visual signatures, whiteout boxes) to a PDF
 * in place — preserving the document catalog, AcroForm fields on retained pages, and
 * original password protection — and return standard PDF bytes ready for atomic C30 save.
 */
export async function applyPdfEditsToBytes(
  baseBytes: Uint8Array,
  snapshot: PdfEditSnapshot,
  options: {
    extraPdfSources?: ReadonlyMap<string, Uint8Array>;
    password?: string;
    initialFormValues?: Record<string, string | boolean>;
    pageViewports?: ReadonlyMap<string, PdfPageViewportGeometry>;
  } = {},
): Promise<{ bytes: Uint8Array; usedStructuralPass: boolean }> {
  const { doc, encryption } = await loadPdfForEditWithEncryptionPreservation(
    baseBytes,
    options.password,
  );
  const origPages = doc.getPages();
  const origCount = origPages.length;
  const needsRebuild =
    snapshot.pages.length !== origCount ||
    snapshot.pages.some((p, idx) => p.origin !== "source" || p.sourceIndex !== idx);
  const hasAnyRotation = snapshot.pages.some((p) => p.rotationDelta !== 0);
  const usedStructuralPass = needsRebuild || hasAnyRotation;

  // Apply AcroForm values on doc BEFORE structural page mutations so widget page lookups stay intact.
  const initialForms = options.initialFormValues ?? {};
  const formDirty = Object.entries(snapshot.formValues).some(
    ([k, v]) => initialForms[k] !== v,
  );
  if (formDirty) {
    try {
      const form = doc.getForm();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      for (const [name, value] of Object.entries(snapshot.formValues)) {
        if (initialForms[name] === value) continue;
        const field = form.getFieldMaybe(name);
        if (!field || field.isReadOnly()) continue;
        if (field instanceof PDFTextField && typeof value === "string") {
          field.setText(value);
        } else if (field instanceof PDFCheckBox && typeof value === "boolean") {
          if (value) field.check();
          else field.uncheck();
        } else if (
          (field instanceof PDFDropdown || field instanceof PDFOptionList) &&
          typeof value === "string"
        ) {
          if (value) field.select(value);
          else field.clear();
        } else if (field instanceof PDFRadioGroup && typeof value === "string") {
          if (value) field.select(value);
          else field.clear();
        }
      }
      form.updateFieldAppearances(font);
    } catch {
      // Ignore if PDF has malformed AcroForm dictionary.
    }
  }

  const pageById = new Map<string, PDFPage>();

  if (needsRebuild) {
    // Materialize inherited boxes/resources/rotation before rewriting the page tree in place.
    materializeInheritedPageAttributes(origPages);

    const usedSourceIndices = new Set<number>();
    const loadedExtras = new Map<string, PDFDocument>();
    const finalPages: Array<{ item: PdfPageItem; page: PDFPage }> = [];

    for (const item of snapshot.pages) {
      let page: PDFPage | undefined;
      if (item.origin === "source") {
        const orig = origPages[item.sourceIndex];
        if (!orig) continue;
        if (!usedSourceIndices.has(item.sourceIndex)) {
          // Retain the exact original PDFPageLeaf ref so AcroForm widgets, bookmarks, and links stay valid.
          page = orig;
          usedSourceIndices.add(item.sourceIndex);
        } else {
          // Duplicated source page: create an independent copy inside the same document.
          const [cloned] = await doc.copyPages(doc, [item.sourceIndex]);
          page = cloned;
        }
      } else if (item.origin === "inserted" && item.extraSourceId) {
        let extDoc = loadedExtras.get(item.extraSourceId);
        if (!extDoc) {
          const extBytes = options.extraPdfSources?.get(item.extraSourceId);
          if (!extBytes) continue;
          extDoc = await PDFDocument.load(extBytes, { ignoreEncryption: true });
          loadedExtras.set(item.extraSourceId, extDoc);
        }
        const [copied] = await doc.copyPages(extDoc, [item.sourceIndex]);
        page = copied;
      } else {
        page = doc.addPage([612, 792]);
      }

      if (!page) continue;
      if (item.rotationDelta !== 0) {
        const baseAngle = page.getRotation().angle;
        page.setRotation(degrees(normalizePageRotation(baseAngle + item.rotationDelta)));
      }
      finalPages.push({ item, page });
      pageById.set(item.id, page);
    }

    const deletedPages: PDFPage[] = [];
    for (let i = 0; i < origCount; i += 1) {
      if (!usedSourceIndices.has(i)) {
        deletedPages.push(origPages[i]);
      }
    }
    if (deletedPages.length > 0) {
      pruneAcroFormFieldsForDeletedPages(doc, deletedPages);
      for (const deleted of deletedPages) {
        doc.context.delete(deleted.ref);
      }
    }

    // Rewrite the root /Pages Kids & Count in place so Catalog, AcroForm, Outlines, Names, and encryption survive intact.
    const pagesRef = doc.catalog.get(PDFName.of("Pages"));
    const rootPages = doc.catalog.Pages();
    rootPages.set(PDFName.of("Kids"), doc.context.obj(finalPages.map(({ page }) => page.ref)));
    rootPages.set(PDFName.of("Count"), PDFNumber.of(finalPages.length));
    if (pagesRef instanceof PDFRef) {
      for (const { page } of finalPages) {
        page.node.setParent(pagesRef);
      }
    }
  } else {
    for (let i = 0; i < snapshot.pages.length; i += 1) {
      const item = snapshot.pages[i];
      const page = origPages[i];
      if (!page) continue;
      if (item.rotationDelta !== 0) {
        const baseAngle = page.getRotation().angle;
        page.setRotation(degrees(normalizePageRotation(baseAngle + item.rotationDelta)));
      }
      pageById.set(item.id, page);
    }
  }

  const helvetica = await doc.embedFont(StandardFonts.Helvetica);

  for (const ann of snapshot.annotations) {
    const page = pageById.get(ann.pageId);
    if (!page) continue;
    const geom = options.pageViewports?.get(ann.pageId) ?? getPageViewportGeometry(page);
    const contentRotate = degrees(geom.rotation);

    if (ann.kind === "highlight") {
      const [r, g, b] = HIGHLIGHT_RGB[ann.swatch] ?? HIGHLIGHT_RGB.yellow;
      const rect = viewportNormRectToPdfRect(geom, ann.x, ann.y, ann.width, ann.height, 4, 6);
      page.drawRectangle({
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        color: pdfRgb(r, g, b),
        opacity: 0.36,
      });
    } else if (ann.kind === "whiteout") {
      const rect = viewportNormRectToPdfRect(geom, ann.x, ann.y, ann.width, ann.height, 6, 6);
      page.drawRectangle({
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        color: pdfRgb(1, 1, 1),
        opacity: 1,
      });
    } else if (ann.kind === "text" && ann.text.trim()) {
      const fontSize = Math.max(8, Math.min(36, ann.fontSize || 12));
      const boxWidth = Math.max(60, ann.width * geom.width);
      const approxChars = Math.max(12, Math.floor(boxWidth / (fontSize * 0.56)));
      const lines = wrapLines(ann.text, approxChars);
      const startVx = ann.x * geom.width + 2;
      let cursorVy = ann.y * geom.height + fontSize;
      for (const line of lines) {
        if (cursorVy > geom.height - 8) break;
        if (line) {
          const origin = viewportPointToPdfPoint(geom, startVx, cursorVy);
          page.drawText(line, {
            x: origin.x,
            y: origin.y,
            size: fontSize,
            font: helvetica,
            color: pdfRgb(0.08, 0.08, 0.12),
            rotate: contentRotate,
          });
        }
        cursorVy += fontSize * 1.3;
      }
    } else if (ann.kind === "note" && ann.text.trim()) {
      const annotSize = 18;
      const vx = Math.max(4, Math.min(Math.max(4, geom.width - annotSize - 4), ann.x * geom.width));
      const vy = Math.max(4, Math.min(Math.max(4, geom.height - annotSize - 4), ann.y * geom.height));
      const p1 = viewportPointToPdfPoint(geom, vx, vy);
      const p2 = viewportPointToPdfPoint(geom, vx + annotSize, vy + annotSize);
      addStickyNoteAnnotation(
        doc,
        page,
        [Math.min(p1.x, p2.x), Math.min(p1.y, p2.y), Math.max(p1.x, p2.x), Math.max(p1.y, p2.y)],
        ann.text.trim(),
      );
    } else if (ann.kind === "draw" && ann.points.length >= 2) {
      const thickness = Math.max(1, Math.min(8, ann.strokeWidth || 2));
      for (let i = 1; i < ann.points.length; i += 1) {
        const a = ann.points[i - 1];
        const b = ann.points[i];
        page.drawLine({
          start: viewportNormToPdfPoint(geom, a.x, a.y),
          end: viewportNormToPdfPoint(geom, b.x, b.y),
          thickness,
          color: pdfRgb(0.11, 0.24, 0.56),
          opacity: 0.92,
        });
      }
    } else if (ann.kind === "signature" && ann.pngDataUrl) {
      const pngBytes = dataUrlToUint8Array(ann.pngDataUrl);
      if (!pngBytes) continue;
      const vx = ann.x * geom.width;
      const vy = ann.y * geom.height;
      const vw = Math.max(30, ann.width * geom.width);
      const vh = Math.max(14, ann.height * geom.height);
      const anchor = viewportPointToPdfPoint(geom, vx, vy + vh);
      try {
        const embedded = await doc.embedPng(pngBytes);
        page.drawImage(embedded, {
          x: anchor.x,
          y: anchor.y,
          width: vw,
          height: vh,
          rotate: contentRotate,
        });
      } catch {
        // Fallback: render label text if PNG decode fails in headless test environments.
        const labelOrigin = viewportPointToPdfPoint(geom, vx, vy + vh - 4);
        page.drawText(ann.label || "Signed", {
          x: labelOrigin.x,
          y: labelOrigin.y,
          size: 14,
          font: helvetica,
          color: pdfRgb(0.08, 0.16, 0.36),
          rotate: contentRotate,
        });
      }
    }
  }

  const savedBytes = await savePdfWithEncryptionPreservation(doc, encryption);
  return {
    bytes: savedBytes,
    usedStructuralPass,
  };
}
