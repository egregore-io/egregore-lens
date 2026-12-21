import { describe, expect, it } from "vitest";
import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFSecurity,
  PDFStream,
  StandardFonts,
  degrees,
} from "@cantoo/pdf-lib";
import type { ReviewSuggestion } from "@/runtime/types/reviews";
import {
  applyPdfEditsToBytes,
  applySuggestionToSnapshot,
  buildPageViewportGeometry,
  cloneSnapshot,
  createInitialSnapshot,
  detectDigitalSignatureBytes,
  detectPdfEncrypted,
  getPageViewportGeometry,
  hasBinaryPdfSnapshotChanges,
  hasStructuralPageChanges,
  inspectPdfMetadata,
  rejectSuggestionInSnapshot,
  revertSuggestionInSnapshot,
  snapshotsEqual,
  suggestionToPdfAnnotations,
  viewportNormRectToPdfRect,
  viewportNormToPdfPoint,
  type PdfUndoEntry,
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
    expect(meta.isEncrypted).toBe(false);
    expect(await detectPdfEncrypted(bytes)).toBe(false);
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
      { id: "s1", pageId: "src-0", kind: "signature", x: 0.5, y: 0.75, width: 0.25, height: 0.08, pngDataUrl: TINY_PNG_DATA_URL, label: "Host D." },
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

  it("preserves AcroForm fields and values on retained pages after page reorder and deletion", async () => {
    const original = await PDFDocument.create();
    const first = original.addPage([400, 600]);
    const second = original.addPage([500, 700]);
    const form = original.getForm();
    const projectName = form.createTextField("project_name");
    projectName.setText("Keep this value");
    projectName.addToPage(first, { x: 20, y: 400, width: 220, height: 20 });
    const pageTwoField = form.createTextField("second_page_note");
    pageTwoField.setText("Page two note");
    pageTwoField.addToPage(second, { x: 30, y: 500, width: 180, height: 20 });

    const base = new Uint8Array(await original.save());
    const snapshot = createInitialSnapshot(2, {
      project_name: "Keep this value",
      second_page_note: "Page two note",
    });
    snapshot.pages.reverse();

    const saved = await applyPdfEditsToBytes(base, snapshot, {
      initialFormValues: snapshot.formValues,
    });
    const parsed = await PDFDocument.load(saved.bytes);
    expect(parsed.getPage(0).getSize()).toEqual({ width: 500, height: 700 });
    expect(parsed.getPage(1).getSize()).toEqual({ width: 400, height: 600 });
    expect(parsed.getForm().getFields().map((item) => item.getName())).toEqual([
      "project_name",
      "second_page_note",
    ]);
    expect(parsed.getForm().getTextField("project_name").getText()).toBe("Keep this value");
    expect(parsed.getForm().getTextField("second_page_note").getText()).toBe("Page two note");

    // Deleting page 1 (second_page_note) prunes only the deleted page's field while retaining project_name
    const deletedSnap = createInitialSnapshot(2, {
      project_name: "Keep this value",
      second_page_note: "Page two note",
    });
    deletedSnap.pages = [deletedSnap.pages[0]];
    const savedDeleted = await applyPdfEditsToBytes(base, deletedSnap, {
      initialFormValues: deletedSnap.formValues,
    });
    const parsedDeleted = await PDFDocument.load(savedDeleted.bytes);
    expect(parsedDeleted.getPageCount()).toBe(1);
    expect(parsedDeleted.getForm().getFields().map((item) => item.getName())).toEqual([
      "project_name",
    ]);
    expect(parsedDeleted.getForm().getTextField("project_name").getText()).toBe("Keep this value");
  });

  it("preserves password protection (both user and owner passwords) across page reorder and edits", async () => {
    const input = await PDFDocument.create();
    const p1 = input.addPage([450, 550]);
    input.addPage([750, 850]);
    const field = input.getForm().createTextField("secret_field");
    field.setText("Confidential");
    field.addToPage(p1, { x: 24, y: 400, width: 200, height: 22 });
    input.encrypt({ ownerPassword: "test-owner", userPassword: "test-reader" });
    const original = new Uint8Array(await input.save());
    await expect(PDFDocument.load(original)).rejects.toThrow();

    const snapshot = createInitialSnapshot(2, { secret_field: "Confidential" });
    snapshot.pages.reverse();
    snapshot.annotations.push({
      id: "note-enc",
      pageId: "src-0",
      kind: "note",
      x: 0.2,
      y: 0.25,
      text: "Encrypted note",
    });

    // Missing or wrong password must refuse instead of writing an unprotected copy
    await expect(applyPdfEditsToBytes(original, snapshot)).rejects.toThrow(/password/i);
    await expect(
      applyPdfEditsToBytes(original, snapshot, { password: "wrong-password" }),
    ).rejects.toThrow(/password/i);

    const output = await applyPdfEditsToBytes(original, snapshot, {
      password: "test-owner",
      initialFormValues: snapshot.formValues,
    });
    await expect(PDFDocument.load(output.bytes)).rejects.toThrow();

    // User password still unlocks with reordered pages and intact AcroForm field
    const unlockedUser = await PDFDocument.load(output.bytes, { password: "test-reader" });
    expect(unlockedUser.getPage(0).getSize()).toEqual({ width: 750, height: 850 });
    expect(unlockedUser.getPage(1).getSize()).toEqual({ width: 450, height: 550 });
    expect(unlockedUser.getForm().getTextField("secret_field").getText()).toBe("Confidential");

    // Owner password also still unlocks
    const unlockedOwner = await PDFDocument.load(output.bytes, { password: "test-owner" });
    expect(unlockedOwner.getPageCount()).toBe(2);
    expect(unlockedOwner.getPage(0).getSize()).toEqual({ width: 750, height: 850 });

    // Also verify AES-128 (V=4/R=4) encryption preservation
    const aes128Doc = await PDFDocument.create();
    aes128Doc.addPage([300, 400]);
    aes128Doc.addPage([500, 600]);
    aes128Doc.encrypt({
      ownerPassword: "aes128-owner",
      userPassword: "aes128-user",
      algorithm: "AES-128",
    });
    const aes128Original = new Uint8Array(await aes128Doc.save());
    const aes128Snap = createInitialSnapshot(2);
    aes128Snap.pages.reverse();
    const aes128Out = await applyPdfEditsToBytes(aes128Original, aes128Snap, {
      password: "aes128-owner",
    });
    await expect(PDFDocument.load(aes128Out.bytes)).rejects.toThrow();
    const aes128Unlocked = await PDFDocument.load(aes128Out.bytes, { password: "aes128-user" });
    expect(aes128Unlocked.getPage(0).getSize()).toEqual({ width: 500, height: 600 });
  });

  it("inverts the PDF.js viewport transform accurately for rotated (90/180/270) and cropped pages", async () => {
    const doc = await PDFDocument.create();
    // Page 0: MediaBox [0, 0, 612, 792] with non-zero CropBox [50, 80, 400, 500] (llx=50, lly=80, urx=400, ury=500 -> 350x420)
    const cropped = doc.addPage([612, 792]);
    cropped.setCropBox(50, 80, 350, 420);

    // Page 1: 90° rotated page [0, 0, 400, 600] -> displayed viewport is 600w x 400h
    const rot90 = doc.addPage([400, 600]);
    rot90.setRotation(degrees(90));

    // Page 2: 180° rotated page [0, 0, 400, 600]
    const rot180 = doc.addPage([400, 600]);
    rot180.setRotation(degrees(180));

    // Page 3: 270° rotated + cropped page
    const rot270Crop = doc.addPage([612, 792]);
    rot270Crop.setCropBox(50, 80, 350, 420);
    rot270Crop.setRotation(degrees(270));

    // Verify pure affine inverse matches forward PDF.js PageViewport transform to < 1e-6 pt
    const testCases: Array<{
      viewBox: [number, number, number, number];
      rotation: 0 | 90 | 180 | 270;
      nx: number;
      ny: number;
      expected: { x: number; y: number };
    }> = [
      // Cropped 0°: viewBox [50, 80, 400, 500] (w=350, h=420)
      { viewBox: [50, 80, 400, 500], rotation: 0, nx: 0.2, ny: 0.25, expected: { x: 120, y: 395 } },
      // Rotated 90°: viewBox [0, 0, 400, 600] (vpW=600, vpH=400) -> px = vy, py = vx
      { viewBox: [0, 0, 400, 600], rotation: 90, nx: 0.25, ny: 0.5, expected: { x: 200, y: 150 } },
      // Rotated 180°: viewBox [0, 0, 400, 600] (vpW=400, vpH=600) -> px = 400 - vx, py = vy
      { viewBox: [0, 0, 400, 600], rotation: 180, nx: 0.25, ny: 0.2, expected: { x: 300, y: 120 } },
      // Rotated 270° + CropBox [50, 80, 400, 500] (vpW=420, vpH=350) -> px = 400 - vy, py = 500 - vx
      { viewBox: [50, 80, 400, 500], rotation: 270, nx: 0.5, ny: 0.2, expected: { x: 330, y: 290 } },
    ];

    for (const tc of testCases) {
      const geom = buildPageViewportGeometry(tc.viewBox, tc.rotation);
      const pt = viewportNormToPdfPoint(geom, tc.nx, tc.ny);
      expect(pt.x).toBeCloseTo(tc.expected.x, 5);
      expect(pt.y).toBeCloseTo(tc.expected.y, 5);
      // Forward project back through geom.transform to verify exact round-trip
      const [a, b, c, d, e, f] = geom.transform;
      const vx = a * pt.x + c * pt.y + e;
      const vy = b * pt.x + d * pt.y + f;
      expect(vx / geom.width).toBeCloseTo(tc.nx, 5);
      expect(vy / geom.height).toBeCloseTo(tc.ny, 5);
    }

    // Verify rectangle inversion on 90° rotated page swaps width/height into PDF user space
    const geom90 = getPageViewportGeometry(rot90);
    const pdfRect90 = viewportNormRectToPdfRect(geom90, 0.1, 0.2, 0.5, 0.25);
    // vx in [60, 360] -> py in [60, 360] (height=300); vy in [80, 180] -> px in [80, 180] (width=100)
    expect(pdfRect90.x).toBeCloseTo(80, 5);
    expect(pdfRect90.y).toBeCloseTo(60, 5);
    expect(pdfRect90.width).toBeCloseTo(100, 5);
    expect(pdfRect90.height).toBeCloseTo(300, 5);

    // End-to-end save test: sticky note /Rect on cropped & rotated pages lands at exact inverted PDF coordinates
    const base = new Uint8Array(await doc.save());
    const snap = createInitialSnapshot(4);
    snap.annotations.push(
      { id: "n-crop", pageId: "src-0", kind: "note", x: 0.2, y: 0.25, text: "Cropped note" },
      { id: "n-rot90", pageId: "src-1", kind: "note", x: 0.25, y: 0.5, text: "Rotated 90 note" },
      { id: "n-rot270-crop", pageId: "src-3", kind: "note", x: 0.5, y: 0.2, text: "Rotated 270 crop note" },
    );

    const saved = await applyPdfEditsToBytes(base, snap);
    const parsed = await PDFDocument.load(saved.bytes);

    const readFirstAnnotRect = (pageIdx: number): [number, number, number, number] => {
      const page = parsed.getPage(pageIdx);
      const annots = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray)!;
      const annotDict = parsed.context.lookup(annots.get(0), PDFDict);
      const rect = annotDict.lookup(PDFName.of("Rect"), PDFArray);
      return [
        rect.lookup(0, PDFNumber).asNumber(),
        rect.lookup(1, PDFNumber).asNumber(),
        rect.lookup(2, PDFNumber).asNumber(),
        rect.lookup(3, PDFNumber).asNumber(),
      ];
    };

    // Page 0 (CropBox [50, 80, 400, 500], 0°): vx=70..88, vy=105..123 -> px=[120, 138], py=[377, 395]
    const r0 = readFirstAnnotRect(0);
    expect(r0[0]).toBeCloseTo(120, 4);
    expect(r0[1]).toBeCloseTo(377, 4);
    expect(r0[2]).toBeCloseTo(138, 4);
    expect(r0[3]).toBeCloseTo(395, 4);

    // Page 1 (90°, [0, 0, 400, 600], vpW=600, vpH=400): vx=150..168, vy=200..218 -> px=[200, 218], py=[150, 168]
    const firstResult = readFirstAnnotRect(1);
    expect(firstResult[0]).toBeCloseTo(200, 4);
    expect(firstResult[1]).toBeCloseTo(150, 4);
    expect(firstResult[2]).toBeCloseTo(218, 4);
    expect(firstResult[3]).toBeCloseTo(168, 4);

    // Page 3 (270° + CropBox [50, 80, 400, 500], vpW=420, vpH=350): vx=210..228, vy=70..88 -> px=[312, 330], py=[272, 290]
    const thirdResult = readFirstAnnotRect(3);
    expect(thirdResult[0]).toBeCloseTo(312, 4);
    expect(thirdResult[1]).toBeCloseTo(272, 4);
    expect(thirdResult[2]).toBeCloseTo(330, 4);
    expect(thirdResult[3]).toBeCloseTo(290, 4);
  });

  it("preserves cleartext XMP /Metadata stream when saving an encrypted PDF with /EncryptMetadata false", async () => {
    const xmpSentinel =
      '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description>T584-CLEAR-XMP-SENTINEL</rdf:Description></rdf:RDF></x:xmpmeta>' +
      '<?xpacket end="w"?>';
    const xmpBytes = new TextEncoder().encode(xmpSentinel);

    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const p1 = doc.addPage([400, 500]);
    p1.drawText("T584-ENCRYPTED-BODY-SECRET", { x: 24, y: 440, size: 14, font });
    doc.addPage([600, 700]);

    const metaDict = doc.context.obj({
      Type: PDFName.of("Metadata"),
      Subtype: PDFName.of("XML"),
      Length: PDFNumber.of(xmpBytes.byteLength),
    });
    const metaRef = doc.context.register(PDFRawStream.of(metaDict, xmpBytes));
    doc.catalog.set(PDFName.of("Metadata"), metaRef);

    // Construct a spec-compliant AES-256 encrypted PDF with /EncryptMetadata false and cleartext XMP stream.
    doc.encrypt({
      ownerPassword: "xmp-owner",
      userPassword: "xmp-user",
      algorithm: "AES-256",
    });
    await doc.flush();
    const encDict = doc.context.lookup(doc.context.trailerInfo.Encrypt, PDFDict);
    encDict.set(PDFName.of("EncryptMetadata"), PDFBool.False);
    const sec = (doc.context as unknown as { security?: PDFSecurity }).security!;
    const origGetEncryptFn = sec.getEncryptFn.bind(sec);
    sec.getEncryptFn = (objNum: number, genNum: number) => {
      if (objNum === metaRef.objectNumber && genNum === metaRef.generationNumber) {
        return (b: Uint8Array) => b;
      }
      return origGetEncryptFn(objNum, genNum);
    };
    const clearXmpEncryptedBytes = new Uint8Array(
      await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false }),
    );

    // Sanity check fixture: encrypted overall, XMP readable in cleartext.
    await expect(PDFDocument.load(clearXmpEncryptedBytes)).rejects.toThrow();
    const fixtureLatin1 = new TextDecoder("latin1").decode(clearXmpEncryptedBytes);
    expect(fixtureLatin1).toContain("T584-CLEAR-XMP-SENTINEL");
    expect(fixtureLatin1).not.toContain("T584-ENCRYPTED-BODY-SECRET");

    // Roundtrip edit: reverse pages and add a sticky note.
    const snap = createInitialSnapshot(2);
    snap.pages.reverse();
    snap.annotations.push({
      id: "xmp-note",
      pageId: "src-1",
      kind: "note",
      x: 0.2,
      y: 0.2,
      text: "Clear XMP note",
    });

    const output = await applyPdfEditsToBytes(clearXmpEncryptedBytes, snap, {
      password: "xmp-user",
    });

    // 1. Saved file remains encrypted (rejects without password, unlocks with user & owner).
    await expect(PDFDocument.load(output.bytes)).rejects.toThrow();
    const unlockedUser = await PDFDocument.load(output.bytes, { password: "xmp-user" });
    expect(unlockedUser.getPageCount()).toBe(2);
    expect(unlockedUser.getPage(0).getSize()).toEqual({ width: 600, height: 700 });
    const unlockedOwner = await PDFDocument.load(output.bytes, { password: "xmp-owner" });
    expect(unlockedOwner.getPageCount()).toBe(2);

    // 2. Saved file preserves /EncryptMetadata false AND cleartext XMP stream (never double-encrypted or corrupted).
    const rawSaved = await PDFDocument.load(output.bytes, { ignoreEncryption: true });
    const savedEncDict = rawSaved.context.lookup(rawSaved.context.trailerInfo.Encrypt, PDFDict);
    expect(savedEncDict.lookupMaybe(PDFName.of("EncryptMetadata"), PDFBool)?.asBoolean()).toBe(false);
    const savedMetaRef = rawSaved.catalog.get(PDFName.of("Metadata"));
    const savedMetaStream = rawSaved.context.lookup(savedMetaRef, PDFStream);
    const decodedXmp = new TextDecoder().decode(savedMetaStream.getContents());
    expect(decodedXmp).toBe(xmpSentinel);

    // 3. Body content remains encrypted while XMP stays cleartext on wire.
    const outLatin1 = new TextDecoder("latin1").decode(output.bytes);
    expect(outLatin1).toContain("T584-CLEAR-XMP-SENTINEL");
    expect(outLatin1).not.toContain("T584-ENCRYPTED-BODY-SECRET");
  });

  it("preserves indirect /DecodeParms references on cleartext XMP /Metadata stream with /EncryptMetadata false", async () => {
    const xmpSentinel =
      '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description>T584-INDIRECT-DECODEPARMS-XMP</rdf:Description></rdf:RDF></x:xmpmeta>' +
      '<?xpacket end="w"?>';
    const xmpBytes = new TextEncoder().encode(xmpSentinel);

    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const p1 = doc.addPage([400, 500]);
    p1.drawText("T584-OBJSTM-SECRET", { x: 24, y: 440, size: 14, font });
    doc.addPage([600, 700]);

    const decodeParmsRef = doc.context.register(
      doc.context.obj({
        Columns: PDFNumber.of(4),
        Predictor: PDFNumber.of(12),
      }),
    );
    const metaDict = doc.context.obj({
      Type: PDFName.of("Metadata"),
      Subtype: PDFName.of("XML"),
      DecodeParms: decodeParmsRef,
      Length: PDFNumber.of(xmpBytes.byteLength),
    });
    const metaRef = doc.context.register(PDFRawStream.of(metaDict, xmpBytes));
    doc.catalog.set(PDFName.of("Metadata"), metaRef);

    doc.encrypt({
      ownerPassword: "xmp-indirect-owner",
      userPassword: "xmp-indirect-user",
      algorithm: "AES-256",
    });
    await doc.flush();
    const encDict = doc.context.lookup(doc.context.trailerInfo.Encrypt, PDFDict);
    encDict.set(PDFName.of("EncryptMetadata"), PDFBool.False);
    const sec = (doc.context as unknown as { security?: PDFSecurity }).security!;
    const origGetEncryptFn = sec.getEncryptFn.bind(sec);
    sec.getEncryptFn = (objNum: number, genNum: number) => {
      if (objNum === metaRef.objectNumber && genNum === metaRef.generationNumber) {
        return (b: Uint8Array) => b;
      }
      return origGetEncryptFn(objNum, genNum);
    };
    // Save with useObjectStreams: true so decodeParmsRef lives inside an encrypted ObjStm
    // (unreachable in rawDoc with ignoreEncryption: true, reachable only in decryptedDoc).
    const fixtureBytes = new Uint8Array(
      await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false }),
    );

    const rawFixture = await PDFDocument.load(fixtureBytes, { ignoreEncryption: true });
    const rawFixtureMeta = rawFixture.context.lookup(metaRef, PDFStream);
    const rawDecodeParmsEntry = rawFixtureMeta.dict.get(PDFName.of("DecodeParms"));
    expect(rawDecodeParmsEntry).toBeInstanceOf(PDFRef);
    expect(rawFixture.context.lookup(rawDecodeParmsEntry)).toBeUndefined();

    const snap = createInitialSnapshot(2);
    snap.pages.reverse();
    const output = await applyPdfEditsToBytes(fixtureBytes, snap, {
      password: "xmp-indirect-user",
    });

    const unlocked = await PDFDocument.load(output.bytes, { password: "xmp-indirect-user" });
    expect(unlocked.getPageCount()).toBe(2);
    expect(unlocked.getPage(0).getSize()).toEqual({ width: 600, height: 700 });

    const rawSaved = await PDFDocument.load(output.bytes, { ignoreEncryption: true });
    const savedMetaRef = rawSaved.catalog.get(PDFName.of("Metadata"));
    const savedMetaStream = rawSaved.context.lookup(savedMetaRef, PDFStream);
    expect(new TextDecoder().decode(savedMetaStream.getContents())).toBe(xmpSentinel);

    const savedDecodeParmsRef = savedMetaStream.dict.get(PDFName.of("DecodeParms"));
    expect(savedDecodeParmsRef).toBeInstanceOf(PDFRef);
    const savedDecodeParms = rawSaved.context.lookupMaybe(savedDecodeParmsRef, PDFDict);
    expect(savedDecodeParms).toBeDefined();
    expect(savedDecodeParms!.lookupMaybe(PDFName.of("Columns"), PDFNumber)?.asNumber()).toBe(4);
    expect(savedDecodeParms!.lookupMaybe(PDFName.of("Predictor"), PDFNumber)?.asNumber()).toBe(12);

    const unlockedMetaRef = unlocked.catalog.get(PDFName.of("Metadata"));
    const unlockedMetaStream = unlocked.context.lookup(unlockedMetaRef, PDFStream);
    const unlockedDecodeParms = unlockedMetaStream.dict.lookupMaybe(
      PDFName.of("DecodeParms"),
      PDFDict,
    );
    expect(unlockedDecodeParms).toBeDefined();
    expect(unlockedDecodeParms!.lookupMaybe(PDFName.of("Columns"), PDFNumber)?.asNumber()).toBe(4);
    expect(unlockedDecodeParms!.lookupMaybe(PDFName.of("Predictor"), PDFNumber)?.asNumber()).toBe(12);

    const outLatin1 = new TextDecoder("latin1").decode(output.bytes);
    expect(outLatin1).toContain("T584-INDIRECT-DECODEPARMS-XMP");
    expect(outLatin1).not.toContain("T584-OBJSTM-SECRET");
  });

  it("converts tracked ReviewSuggestions by kind and keeps pending/rejected changes out of saved PDF bytes", async () => {
    const baseBytes = await makeFixturePdf();
    const meta = await inspectPdfMetadata(baseBytes);
    const initialFormValues = Object.fromEntries(meta.formFields.map((f) => [f.name, f.value]));
    const baseline = createInitialSnapshot(meta.pageCount, initialFormValues);

    const makeSug = (overrides: Partial<ReviewSuggestion>): ReviewSuggestion => ({
      id: "SUG-1",
      path: "/tmp/nda.pdf",
      thread_id: null,
      author: "triage",
      summary: "Tighten clause",
      base_hash: "abc",
      kind: "text_replace",
      page: 1,
      rect: { x: 0.1, y: 0.2, width: 0.45, height: 0.05 },
      before_text: "2.4x under burst load",
      after_text: "3.1x under peak load",
      anchor_key: "p1:b1",
      payload: {},
      status: "pending",
      created_at: 1000,
      updated_at: 1000,
      ...overrides,
    });

    // 1. Verify suggestionToPdfAnnotations mapping across kinds
    const replaceAnns = suggestionToPdfAnnotations(makeSug({ id: "SUG-R" }), "src-0");
    expect(replaceAnns).toHaveLength(2);
    expect(replaceAnns[0]).toMatchObject({
      kind: "whiteout",
      pageId: "src-0",
      suggestionId: "SUG-R",
    });
    expect(replaceAnns[1]).toMatchObject({
      kind: "text",
      pageId: "src-0",
      text: "3.1x under peak load",
      suggestionId: "SUG-R",
    });

    expect(
      suggestionToPdfAnnotations(
        makeSug({ id: "SUG-I", kind: "text_insert", rect: null, after_text: "Inserted clause" }),
        "src-0",
      ),
    ).toMatchObject([{ kind: "text", text: "Inserted clause", suggestionId: "SUG-I" }]);

    expect(
      suggestionToPdfAnnotations(
        makeSug({ id: "SUG-H", kind: "highlight", payload: { swatch: "mint" } }),
        "src-0",
      ),
    ).toMatchObject([{ kind: "highlight", swatch: "mint", suggestionId: "SUG-H" }]);

    expect(
      suggestionToPdfAnnotations(makeSug({ id: "SUG-W", kind: "whiteout" }), "src-0"),
    ).toMatchObject([{ kind: "whiteout", suggestionId: "SUG-W" }]);

    expect(
      suggestionToPdfAnnotations(
        makeSug({ id: "SUG-N", kind: "note", after_text: "", summary: "Check cap" }),
        "src-0",
      ),
    ).toMatchObject([{ kind: "note", text: "Check cap", suggestionId: "SUG-N" }]);

    // 2. Pending or rejected suggestions are NEVER baked into saved PDF bytes
    const pendingBytes = await applyPdfEditsToBytes(baseBytes, baseline, {
      initialFormValues,
    });
    const rejectedSnap = rejectSuggestionInSnapshot(baseline, "SUG-R");
    expect(rejectedSnap.suggestionStates?.["SUG-R"]).toBe("rejected");
    expect(hasBinaryPdfSnapshotChanges(baseline, rejectedSnap)).toBe(false);
    const rejectedBytes = await applyPdfEditsToBytes(baseBytes, rejectedSnap, {
      initialFormValues,
    });
    const baselineDoc = await PDFDocument.load(baseBytes);
    const baselineAnnotCount = baselineDoc.getPage(0).node.Annots()?.size() ?? 0;
    const pendingDoc = await PDFDocument.load(pendingBytes.bytes);
    const rejectedDoc = await PDFDocument.load(rejectedBytes.bytes);
    expect(pendingDoc.getPage(0).node.Annots()?.size() ?? 0).toBe(baselineAnnotCount);
    expect(rejectedDoc.getPage(0).node.Annots()?.size() ?? 0).toBe(baselineAnnotCount);
    expect(pendingDoc.getForm().getTextField("party_name").getText()).toBe("Acme Corp");
    expect(rejectedDoc.getForm().getTextField("party_name").getText()).toBe("Acme Corp");
    expect(
      new TextDecoder("latin1").decode(pendingBytes.bytes),
    ).not.toContain("3.1x under peak load");
    expect(
      new TextDecoder("latin1").decode(rejectedBytes.bytes),
    ).not.toContain("3.1x under peak load");
    expect(baselineDoc.getPageCount()).toBe(3);

    // 3. Accepting a text_replace + note + form_value suggestion produces real serialized PDF edits
    const acceptedReplace = applySuggestionToSnapshot(
      baseline,
      makeSug({ id: "SUG-R", kind: "text_replace", after_text: "T652-ACCEPTED-TEXT" }),
      "src-0",
    );
    expect(hasBinaryPdfSnapshotChanges(baseline, acceptedReplace)).toBe(true);
    expect(acceptedReplace.suggestionStates?.["SUG-R"]).toBe("accepted");
    expect(acceptedReplace.annotations.filter((a) => a.suggestionId === "SUG-R")).toHaveLength(2);

    const acceptedAll = applySuggestionToSnapshot(
      applySuggestionToSnapshot(
        acceptedReplace,
        makeSug({ id: "SUG-N", kind: "note", after_text: "Accepted sticky note" }),
        "src-0",
      ),
      makeSug({
        id: "SUG-F",
        kind: "form_value",
        anchor_key: "party_name",
        payload: { fieldName: "party_name", fieldValue: "Egregore AI Inc" },
      }),
      "src-0",
    );

    const savedAccepted = await applyPdfEditsToBytes(baseBytes, acceptedAll, {
      initialFormValues,
    });
    const savedDoc = await PDFDocument.load(savedAccepted.bytes, { updateMetadata: false });
    expect(savedDoc.getForm().getTextField("party_name").getText()).toBe("Egregore AI Inc");
    const annots = savedDoc.getPage(0).node.lookupMaybe(PDFName.of("Annots"), PDFArray);
    expect(annots).toBeDefined();
    expect(annots!.size()).toBe(baselineAnnotCount + 1);
    const uncompressedText = new TextDecoder("latin1").decode(savedAccepted.bytes);
    expect(uncompressedText).toContain("Accepted sticky note");
    expect(savedAccepted.bytes.byteLength).toBeGreaterThan(pendingBytes.bytes.byteLength);

    // 4. Undoing an accepted suggestion removes its annotations cleanly and restores prior state
    const undoEntry: PdfUndoEntry = {
      snapshot: cloneSnapshot(baseline),
      label: "Accept @triage suggestion",
      kind: "ai_accept",
      suggestionChange: {
        id: "SUG-R",
        prevStatus: "pending",
        nextStatus: "accepted",
      },
    };
    const reverted = revertSuggestionInSnapshot(
      acceptedReplace,
      undoEntry.suggestionChange!.id,
      undoEntry.suggestionChange!.prevStatus,
    );
    expect(reverted.annotations).toEqual([]);
    expect(reverted.suggestionStates?.["SUG-R"]).toBeUndefined();
    expect(snapshotsEqual(reverted, undoEntry.snapshot)).toBe(true);
    expect(hasBinaryPdfSnapshotChanges(baseline, reverted)).toBe(false);
  });
});
