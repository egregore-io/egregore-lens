import { describe, expect, it } from "vitest";
import { PDFDocument, PDFName, PDFArray, StandardFonts } from "@cantoo/pdf-lib";
import {
  applyPdfEditsToBytes,
  createInitialSnapshot,
  detectDigitalSignatureBytes,
  hasStructuralPageChanges,
  inspectPdfMetadata,
} from "./pdfDocumentModel";

async function makeFixturePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([612, 792]);
  p1.drawText("Mutual Non-Disclosure Agreement — Page 1", { x: 48, y: 720, size: 16, font });
  const form = doc.getForm();
  const party = form.createTextField("party_name");
  party.setText("Acme Corp");
  party.addToPage(p1, { x: 48, y: 640, width: 220, height: 24 });
  const agree = form.createCheckBox("agree_terms");
  agree.addToPage(p1, { x: 48, y: 600, width: 16, height: 16 });
  const term = form.createDropdown("term_years");
  term.addOptions(["1 year", "2 years", "3 years"]);
  term.select("2 years");
  term.addToPage(p1, { x: 48, y: 550, width: 140, height: 24 });

  const p2 = doc.addPage([612, 792]);
  p2.drawText("Confidentiality Clauses — Page 2", { x: 48, y: 720, size: 16, font });

  const p3 = doc.addPage([612, 792]);
  p3.drawText("Appendix A — Page 3", { x: 48, y: 720, size: 16, font });

  return new Uint8Array(await doc.save());
}

// 1x1 transparent PNG data URL for deterministic signature embedding test
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("pdfDocumentModel", () => {
  it("inspects page count, AcroForm fields, and unsigned status accurately", async () => {
    const bytes = await makeFixturePdf();
    const meta = await inspectPdfMetadata(bytes);
    expect(meta.pageCount).toBe(3);
    expect(meta.hasDigitalSignature).toBe(false);
    expect(meta.formFields.map((f) => [f.name, f.kind, f.value])).toEqual([
      ["party_name", "text", "Acme Corp"],
      ["agree_terms", "checkbox", false],
      ["term_years", "dropdown", "2 years"],
    ]);
  });

  it("detects cryptographic PDF signatures via ByteRange + Sig markers", () => {
    const unsigned = new TextEncoder().encode("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF");
    const signed = new TextEncoder().encode(
      "%PDF-1.7\n5 0 obj << /Type /Sig /SubFilter /adbe.pkcs7.detached /ByteRange [0 100 200 300] >> endobj\n%%EOF",
    );
    expect(detectDigitalSignatureBytes(unsigned)).toBe(false);
    expect(detectDigitalSignatureBytes(signed)).toBe(true);
  });

  it("applies highlights, sticky notes, text, ink draw, whiteout, visual sign, and AcroForm edits losslessly", async () => {
    const baseBytes = await makeFixturePdf();
    const meta = await inspectPdfMetadata(baseBytes);
    const initialFormValues = Object.fromEntries(meta.formFields.map((f) => [f.name, f.value]));
    const snap = createInitialSnapshot(meta.pageCount, initialFormValues);

    snap.formValues.party_name = "Egregore Labs";
    snap.formValues.agree_terms = true;
    snap.formValues.term_years = "3 years";
    snap.annotations.push(
      { id: "h1", pageId: "src-0", kind: "highlight", x: 0.1, y: 0.1, width: 0.4, height: 0.04, swatch: "yellow" },
      { id: "n1", pageId: "src-0", kind: "note", x: 0.7, y: 0.2, text: "Verify indemnity cap" },
      { id: "t1", pageId: "src-1", kind: "text", x: 0.1, y: 0.3, width: 0.4, height: 0.08, text: "Reviewed Nov 2026", fontSize: 12 },
      { id: "d1", pageId: "src-1", kind: "draw", points: [{ x: 0.2, y: 0.4 }, { x: 0.35, y: 0.45 }], strokeWidth: 2 },
      { id: "w1", pageId: "src-1", kind: "whiteout", x: 0.1, y: 0.5, width: 0.25, height: 0.05 },
      { id: "s1", pageId: "src-0", kind: "signature", x: 0.5, y: 0.75, width: 0.25, height: 0.08, pngDataUrl: TINY_PNG_DATA_URL, label: "Earl D." },
    );

    expect(hasStructuralPageChanges(snap, 3)).toBe(false);

    const { bytes, usedStructuralPass } = await applyPdfEditsToBytes(baseBytes, snap, {
      initialFormValues,
    });
    expect(usedStructuralPass).toBe(false);
    expect(bytes.byteLength).toBeGreaterThan(baseBytes.byteLength);

    // Reload saved PDF and verify AcroForm values & standard /Text annotation persisted
    const reloaded = await PDFDocument.load(bytes);
    expect(reloaded.getPageCount()).toBe(3);
    const form = reloaded.getForm();
    expect(form.getTextField("party_name").getText()).toBe("Egregore Labs");
    expect(form.getCheckBox("agree_terms").isChecked()).toBe(true);
    expect(form.getDropdown("term_years").getSelected()).toEqual(["3 years"]);

    const annots = reloaded.getPage(0).node.lookupMaybe(PDFName.of("Annots"), PDFArray);
    expect(annots).toBeDefined();
    expect(annots!.size()).toBeGreaterThanOrEqual(1);
  });

  it("applies structural page reorder, rotation, deletion, and blank/PDF insertion", async () => {
    const baseBytes = await makeFixturePdf();
    const extraDoc = await PDFDocument.create();
    extraDoc.addPage([400, 600]);
    const extraBytes = new Uint8Array(await extraDoc.save());

    const snap = createInitialSnapshot(3);
    // Reorder [Page 2 rotated 90°, Page 1, Inserted external page, Blank page] (Page 3 deleted)
    snap.pages = [
      { id: "src-1", origin: "source", sourceIndex: 1, rotationDelta: 90 },
      { id: "src-0", origin: "source", sourceIndex: 0, rotationDelta: 0 },
      { id: "ins-1", origin: "inserted", sourceIndex: 0, extraSourceId: "ext-1", rotationDelta: 0 },
      { id: "blk-1", origin: "blank", sourceIndex: 0, rotationDelta: 0 },
    ];
    expect(hasStructuralPageChanges(snap, 3)).toBe(true);

    const { bytes, usedStructuralPass } = await applyPdfEditsToBytes(baseBytes, snap, {
      extraPdfSources: new Map([["ext-1", extraBytes]]),
    });
    expect(usedStructuralPass).toBe(true);

    const reloaded = await PDFDocument.load(bytes);
    expect(reloaded.getPageCount()).toBe(4);
    expect(reloaded.getPage(0).getRotation().angle).toBe(90);
    expect(reloaded.getPage(2).getSize()).toEqual({ width: 400, height: 600 });
    expect(reloaded.getPage(3).getSize()).toEqual({ width: 612, height: 792 });
  });
});
