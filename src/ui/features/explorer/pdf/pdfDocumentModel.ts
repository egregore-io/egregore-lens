import {
  PDFArray,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFName,
  PDFOptionList,
  PDFRadioGroup,
  PDFSignature,
  PDFString,
  PDFTextField,
  StandardFonts,
  degrees,
  rgb as pdfRgb,
  type PDFPage,
} from "@cantoo/pdf-lib";

export type PdfTool =
  | "select"
  | "highlight"
  | "note"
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
    }
  | {
      id: string;
      pageId: string;
      kind: "note";
      x: number;
      y: number;
      text: string;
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
    }
  | {
      id: string;
      pageId: string;
      kind: "draw";
      points: PdfPoint[];
      strokeWidth: number;
    }
  | {
      id: string;
      pageId: string;
      kind: "whiteout";
      x: number;
      y: number;
      width: number;
      height: number;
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

export function snapshotsEqual(a: PdfEditSnapshot, b: PdfEditSnapshot): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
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

export async function inspectPdfMetadata(
  bytes: Uint8Array,
  password?: string,
): Promise<{
  pageCount: number;
  hasDigitalSignature: boolean;
  formFields: PdfFormFieldMeta[];
}> {
  let hasDigitalSignature = detectDigitalSignatureBytes(bytes);
  const doc = await PDFDocument.load(bytes, {
    ignoreEncryption: !password,
    ...(password ? { password } : {}),
  });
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

function addStickyNoteAnnotation(
  doc: PDFDocument,
  page: PDFPage,
  x: number,
  y: number,
  text: string,
): void {
  const annotSize = 18;
  const annotDict = doc.context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of("Text"),
    Rect: [x, Math.max(0, y - annotSize), x + annotSize, y],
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
 * and return real standard PDF bytes ready for atomic C30 save.
 */
export async function applyPdfEditsToBytes(
  baseBytes: Uint8Array,
  snapshot: PdfEditSnapshot,
  options: {
    extraPdfSources?: ReadonlyMap<string, Uint8Array>;
    password?: string;
    initialFormValues?: Record<string, string | boolean>;
  } = {},
): Promise<{ bytes: Uint8Array; usedStructuralPass: boolean }> {
  const srcDoc = await PDFDocument.load(baseBytes, {
    ignoreEncryption: !options.password,
    ...(options.password ? { password: options.password } : {}),
  });
  const origCount = srcDoc.getPageCount();
  const needsRebuild =
    snapshot.pages.length !== origCount ||
    snapshot.pages.some((p, idx) => p.origin !== "source" || p.sourceIndex !== idx);
  const hasAnyRotation = snapshot.pages.some((p) => p.rotationDelta !== 0);
  const usedStructuralPass = needsRebuild || hasAnyRotation;

  // Apply AcroForm values on srcDoc BEFORE optional structural copy (and on in-place doc).
  const initialForms = options.initialFormValues ?? {};
  const formDirty = Object.entries(snapshot.formValues).some(
    ([k, v]) => initialForms[k] !== v,
  );
  if (formDirty) {
    try {
      const form = srcDoc.getForm();
      const font = await srcDoc.embedFont(StandardFonts.Helvetica);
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

  let outDoc: PDFDocument;
  const pageById = new Map<string, PDFPage>();

  if (needsRebuild) {
    outDoc = await PDFDocument.create();
    const loadedExtras = new Map<string, PDFDocument>();
    for (const item of snapshot.pages) {
      let page: PDFPage;
      if (item.origin === "source") {
        const [copied] = await outDoc.copyPages(srcDoc, [item.sourceIndex]);
        page = outDoc.addPage(copied);
      } else if (item.origin === "inserted" && item.extraSourceId) {
        let extDoc = loadedExtras.get(item.extraSourceId);
        if (!extDoc) {
          const extBytes = options.extraPdfSources?.get(item.extraSourceId);
          if (!extBytes) continue;
          extDoc = await PDFDocument.load(extBytes, { ignoreEncryption: true });
          loadedExtras.set(item.extraSourceId, extDoc);
        }
        const [copied] = await outDoc.copyPages(extDoc, [item.sourceIndex]);
        page = outDoc.addPage(copied);
      } else {
        page = outDoc.addPage([612, 792]);
      }
      if (item.rotationDelta !== 0) {
        const baseAngle = page.getRotation().angle;
        page.setRotation(degrees((baseAngle + item.rotationDelta) % 360));
      }
      pageById.set(item.id, page);
    }
  } else {
    outDoc = srcDoc;
    const pages = outDoc.getPages();
    for (let i = 0; i < snapshot.pages.length; i += 1) {
      const item = snapshot.pages[i];
      const page = pages[i];
      if (!page) continue;
      if (item.rotationDelta !== 0) {
        const baseAngle = page.getRotation().angle;
        page.setRotation(degrees((baseAngle + item.rotationDelta) % 360));
      }
      pageById.set(item.id, page);
    }
  }

  const helvetica = await outDoc.embedFont(StandardFonts.Helvetica);

  for (const ann of snapshot.annotations) {
    const page = pageById.get(ann.pageId);
    if (!page) continue;
    const { width: pw, height: ph } = page.getSize();

    if (ann.kind === "highlight") {
      const [r, g, b] = HIGHLIGHT_RGB[ann.swatch] ?? HIGHLIGHT_RGB.yellow;
      const rw = Math.max(4, ann.width * pw);
      const rh = Math.max(6, ann.height * ph);
      page.drawRectangle({
        x: ann.x * pw,
        y: Math.max(0, ph - (ann.y + ann.height) * ph),
        width: rw,
        height: rh,
        color: pdfRgb(r, g, b),
        opacity: 0.36,
      });
    } else if (ann.kind === "whiteout") {
      const rw = Math.max(6, ann.width * pw);
      const rh = Math.max(6, ann.height * ph);
      page.drawRectangle({
        x: ann.x * pw,
        y: Math.max(0, ph - (ann.y + ann.height) * ph),
        width: rw,
        height: rh,
        color: pdfRgb(1, 1, 1),
        opacity: 1,
      });
    } else if (ann.kind === "text" && ann.text.trim()) {
      const fontSize = Math.max(8, Math.min(36, ann.fontSize || 12));
      const boxWidth = Math.max(60, ann.width * pw);
      const approxChars = Math.max(12, Math.floor(boxWidth / (fontSize * 0.56)));
      const lines = wrapLines(ann.text, approxChars);
      let cursorY = ph - ann.y * ph - fontSize;
      for (const line of lines) {
        if (cursorY < 8) break;
        if (line) {
          page.drawText(line, {
            x: ann.x * pw + 2,
            y: cursorY,
            size: fontSize,
            font: helvetica,
            color: pdfRgb(0.08, 0.08, 0.12),
          });
        }
        cursorY -= fontSize * 1.3;
      }
    } else if (ann.kind === "note" && ann.text.trim()) {
      const nx = Math.max(4, Math.min(pw - 22, ann.x * pw));
      const ny = Math.max(22, Math.min(ph - 4, ph - ann.y * ph));
      addStickyNoteAnnotation(outDoc, page, nx, ny, ann.text.trim());
    } else if (ann.kind === "draw" && ann.points.length >= 2) {
      const thickness = Math.max(1, Math.min(8, ann.strokeWidth || 2));
      for (let i = 1; i < ann.points.length; i += 1) {
        const a = ann.points[i - 1];
        const b = ann.points[i];
        page.drawLine({
          start: { x: a.x * pw, y: ph - a.y * ph },
          end: { x: b.x * pw, y: ph - b.y * ph },
          thickness,
          color: pdfRgb(0.11, 0.24, 0.56),
          opacity: 0.92,
        });
      }
    } else if (ann.kind === "signature" && ann.pngDataUrl) {
      const pngBytes = dataUrlToUint8Array(ann.pngDataUrl);
      if (!pngBytes) continue;
      try {
        const embedded = await outDoc.embedPng(pngBytes);
        const rw = Math.max(30, ann.width * pw);
        const rh = Math.max(14, ann.height * ph);
        page.drawImage(embedded, {
          x: ann.x * pw,
          y: Math.max(0, ph - (ann.y + ann.height) * ph),
          width: rw,
          height: rh,
        });
      } catch {
        // Fallback: render label text if PNG decode fails in headless test environments.
        page.drawText(ann.label || "Signed", {
          x: ann.x * pw,
          y: Math.max(8, ph - (ann.y + ann.height) * ph + 4),
          size: 14,
          font: helvetica,
          color: pdfRgb(0.08, 0.16, 0.36),
        });
      }
    }
  }

  const savedBytes = await outDoc.save({ useObjectStreams: false });
  return {
    bytes: new Uint8Array(savedBytes),
    usedStructuralPass,
  };
}
