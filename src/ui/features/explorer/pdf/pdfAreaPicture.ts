import type * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { HIGHLIGHT_RGB, normalizePageRotation, type PdfAnnotation, type PdfPageItem } from "./pdfDocumentModel";
import type { PdfPageRect } from "./pdfPageElements";

const LONGEST_SIDE = 2000;
/** An area of a page as a picture, with what the person has put on it, saved or not. Null when it cannot be drawn. */
export async function pictureOfPdfArea({ doc, item, area, annotations, name }: {
  doc: pdfjs.PDFDocumentProxy | null;
  item: PdfPageItem;
  area: PdfPageRect;
  annotations: readonly PdfAnnotation[];
  name: string;
}): Promise<File | null> {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return null;
  const page = item.origin === "blank" ? null : await doc?.getPage(item.sourceIndex + 1);
  if (item.origin !== "blank" && !page) return null;
  const rotation = normalizePageRotation((page?.rotate ?? 0) + item.rotationDelta);
  const upright = rotation === 0 || rotation === 180;
  const plain = page?.getViewport({ scale: 1, rotation }) ?? { width: upright ? 612 : 792, height: upright ? 792 : 612 };
  const scale = Math.min(3, LONGEST_SIDE / Math.max(area.width * plain.width, area.height * plain.height));
  const width = plain.width * scale;
  const height = plain.height * scale;
  canvas.width = Math.max(1, Math.round(area.width * width));
  canvas.height = Math.max(1, Math.round(area.height * height));
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  if (page) {
    const viewport = page.getViewport({ scale, rotation, offsetX: -area.x * width, offsetY: -area.y * height });
    await page.render({ canvas, canvasContext: context, viewport }).promise;
  }
  context.setTransform(1, 0, 0, 1, -area.x * width, -area.y * height);
  for (const one of annotations) {
    if (one.kind === "highlight" || one.kind === "whiteout") {
      context.fillStyle = one.kind === "highlight" ? `rgb(${HIGHLIGHT_RGB[one.swatch].map((part) => Math.round(part * 255)).join(" ")} / 0.38)` : "white";
      context.fillRect(one.x * width, one.y * height, one.width * width, one.height * height);
    } else if (one.kind === "draw") {
      context.strokeStyle = "#1d4ed8";
      context.lineWidth = one.strokeWidth * scale;
      context.lineJoin = context.lineCap = "round";
      context.beginPath();
      one.points.forEach((point) => context.lineTo(point.x * width, point.y * height));
      context.stroke();
    } else if (one.kind === "text" || one.kind === "note") {
      const size = (one.kind === "text" ? one.fontSize : 10) * scale;
      context.fillStyle = "black";
      context.font = `${size}px sans-serif`;
      one.text.split("\n").forEach((line, index) => context.fillText(line, one.x * width, one.y * height + size * (1 + index * 1.25)));
    } else if (one.kind === "signature") {
      const picture = new Image();
      picture.src = one.pngDataUrl;
      await picture.decode();
      context.drawImage(picture, one.x * width, one.y * height, one.width * width, one.height * height);
    }
  }
  const png = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  return png && new File([png], name, { type: "image/png" });
}
