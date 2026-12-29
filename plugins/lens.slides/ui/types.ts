import slideContentCss from "./slideContent.css?raw";

export type SlideElementKind =
  | "title"
  | "subtitle"
  | "body"
  | "textbox"
  | "shape"
  | "picture"
  | "group"
  | "table"
  | "chart"
  | "connector"
  | string;

export type SlideElement = {
  dataPath: string;
  kind: SlideElementKind;
  name: string;
  text: string;
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  fontSizePt: number | null;
  bold: boolean | null;
  italic: boolean | null;
  align: string | null;
  color: string | null;
  geometry: string | null;
  editable: boolean;
};

export type SlideModel = {
  index: number;
  title: string;
  layout: string;
  notes: string;
  html: string;
  htmlComplete?: boolean;
  htmlOmittedImages?: number;
  htmlOmittedReasons?: string[];
  htmlTruncated?: boolean;
  elements: SlideElement[];
};

export type SlidesInspectResult = {
  path: string;
  extension: string;
  sizeBytes: number;
  legacyPpt: boolean;
  oversize: boolean;
  officecliAvailable: boolean;
  officecliVersion: string | null;
  widthPt: number;
  heightPt: number;
  widthPx: number;
  heightPx: number;
  aspectRatio: string;
  slideCount: number;
  slides: SlideModel[];
  canUndo: boolean;
  canRedo: boolean;
  undoDepth: number;
  redoDepth: number;
  error: string | null;
};

export type SlidesApplyOpsResult = {
  stagedPath: string;
  applied: number;
  widthPt: number;
  heightPt: number;
  widthPx: number;
  heightPx: number;
  aspectRatio: string;
  slideCount: number;
  slides: SlideModel[];
  canUndo: boolean;
  canRedo: boolean;
  undoDepth: number;
  redoDepth: number;
};

export type SlidesValidateResult = {
  valid: boolean;
  errors: string[];
};

export type SlideOp =
  | { op: "undo" }
  | { op: "redo" }
  | { op: "set_text"; dataPath: string; text: string }
  | {
      op: "set_style";
      dataPath: string;
      fontSizePt?: number;
      bold?: boolean;
      italic?: boolean;
      align?: "left" | "center" | "right" | "justify";
      color?: string;
      fill?: string;
    }
  | {
      op: "set_bounds";
      dataPath: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    }
  | {
      op: "add_textbox";
      slideIndex: number;
      text: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    }
  | {
      op: "add_shape";
      slideIndex: number;
      shapeType?:
        | "rect"
        | "roundRect"
        | "ellipse"
        | "triangle"
        | "diamond"
        | "parallelogram"
        | "rightArrow"
        | "star5";
      text?: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      fill?: string;
    }
  | {
      op: "add_image";
      slideIndex: number;
      imagePath: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    }
  | { op: "remove_element"; dataPath: string }
  | {
      op: "add_slide";
      afterIndex?: number;
      layout?: string;
      title?: string;
      body?: string;
    }
  | { op: "duplicate_slide"; slideIndex: number }
  | { op: "move_slide"; fromIndex: number; toIndex: number }
  | { op: "delete_slide"; slideIndex: number }
  | { op: "set_notes"; slideIndex: number; notes: string };

export type SlideZoom = "fit" | "75" | "100" | "125";

export type SlidesBackendInvoke = <T = unknown>(
  verb: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export type SlidesToastFn = (input: {
  message: string;
  kind?: "info" | "success" | "error";
}) => void;

export type SlideSwatch = Readonly<{
  index: number;
  label: string;
  className: string;
  darkHexDigits: string;
  lightHexDigits: string;
}>;

export const SLIDE_SWATCHES: readonly SlideSwatch[] = Object.freeze([
  {
    index: 0,
    label: "Primary ink",
    className: "sl-swatch-0",
    darkHexDigits: "FAFAFA",
    lightHexDigits: "18181B",
  },
  {
    index: 1,
    label: "Theme accent",
    className: "sl-swatch-1",
    darkHexDigits: "D4D4D8",
    lightHexDigits: "1D4ED8",
  },
  {
    index: 2,
    label: "Positive accent",
    className: "sl-swatch-2",
    darkHexDigits: "34D399",
    lightHexDigits: "065F46",
  },
  {
    index: 3,
    label: "Warm accent",
    className: "sl-swatch-3",
    darkHexDigits: "F59E0B",
    lightHexDigits: "92400E",
  },
]);

export const FIFTY_MIB_BYTES = 50 * 1024 * 1024;
export const MIN_FONT_SIZE_PT = 11;
export const MAX_FONT_SIZE_PT = 44;
export const FONT_SIZE_STEP_PT = 2;

export function isLightThemeDocument(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "light";
}

export function swatchWireColor(swatch: SlideSwatch, lightTheme = isLightThemeDocument()): string {
  const digits = lightTheme ? swatch.lightHexDigits : swatch.darkHexDigits;
  return `${String.fromCharCode(35)}${digits}`;
}

export function resolveActiveSwatchIndex(color: string | null | undefined): number {
  if (!color) return 0;
  const normalized = color.replace(/^#/, "").trim().toUpperCase();
  if (!normalized) return 0;
  const match = SLIDE_SWATCHES.find(
    (s) => s.darkHexDigits === normalized || s.lightHexDigits === normalized,
  );
  return match ? match.index : -1;
}

export function isTextEditableElement(element: SlideElement | null | undefined): boolean {
  if (!element || !element.editable) return false;
  return (
    element.kind === "title" ||
    element.kind === "subtitle" ||
    element.kind === "body" ||
    element.kind === "textbox" ||
    element.kind === "shape"
  );
}

export function getDefaultSelectedDataPath(slide: SlideModel | null | undefined): string | null {
  if (!slide || slide.elements.length === 0) return null;
  const firstText = slide.elements.find((el) => isTextEditableElement(el));
  if (firstText) return firstText.dataPath;
  const firstEditable = slide.elements.find((el) => el.editable);
  return firstEditable ? firstEditable.dataPath : null;
}

export function sanitizeSelectedDataPath(
  slide: SlideModel | null | undefined,
  currentDataPath: string | null,
): string | null {
  if (!slide || slide.elements.length === 0) return null;
  if (currentDataPath && slide.elements.some((el) => el.dataPath === currentDataPath)) {
    return currentDataPath;
  }
  return getDefaultSelectedDataPath(slide);
}

export function formatBytes(sizeBytes: number | null | undefined): string {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return "0 B";
  }
  if (sizeBytes < 1024) return `${Math.round(sizeBytes)} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(sizeBytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function formatVersionTag(version: string | null | undefined): string {
  if (!version || !version.trim()) return "officecli";
  const cleaned = version.trim().replace(/^officecli\s*/i, "");
  if (!cleaned) return "officecli";
  return /^v/i.test(cleaned) ? `officecli ${cleaned}` : `officecli v${cleaned}`;
}

export function formatAspectDescriptor(aspectRatio: string | null | undefined): string {
  const ratio = (aspectRatio || "16:9").trim();
  if (ratio === "16:9") return "16:9 widescreen";
  return ratio;
}

export function fileBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

export function defaultPdfFileName(filePath: string): string {
  const base = fileBasename(filePath);
  const replaced = base.replace(/\.(pptx|ppt)$/i, ".pdf");
  return replaced.endsWith(".pdf") ? replaced : `${replaced}.pdf`;
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export type SlideExportCompleteness = {
  complete: boolean;
  missingHtmlSlides: number[];
  omittedImageSlides: number[];
  truncatedSlides: number[];
  incompleteSlides: number[];
  summary: string;
};

const DATA_IMAGE_OMITTED_ATTR_RE =
  /\bdata-image-omitted(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gi;

function formatSlideList(nums: readonly number[]): string {
  return nums.length === 1 ? `slide ${nums[0]}` : `slides ${nums.join(", ")}`;
}

export function analyzeExportCompleteness(
  slides: readonly SlideModel[],
): SlideExportCompleteness {
  const missingHtmlSlides: number[] = [];
  const omittedImageSet = new Set<number>();
  const oversizeImageSlides: number[] = [];
  const svgImageSlides: number[] = [];
  const externalImageSlides: number[] = [];
  const cssSvgBgSlides: number[] = [];
  const cssBgSlides: number[] = [];
  const blockedMediaSlides: number[] = [];
  const truncatedSlides: number[] = [];
  const incompleteSet = new Set<number>();

  slides.forEach((slide, idx) => {
    const slideNum = slide.index || idx + 1;
    const html = typeof slide.html === "string" ? slide.html.trim() : "";
    let slideIncomplete = false;
    const reasons = new Set<string>(
      Array.isArray(slide.htmlOmittedReasons) ? slide.htmlOmittedReasons : [],
    );

    if (html) {
      DATA_IMAGE_OMITTED_ATTR_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = DATA_IMAGE_OMITTED_ATTR_RE.exec(html)) !== null) {
        const marker = (match[1] ?? match[2] ?? match[3] ?? "").trim().toLowerCase();
        if (marker === "svg") {
          reasons.add("svg-image");
        } else if (marker === "blocked") {
          reasons.add("external-image");
        } else {
          reasons.add("oversize-image");
        }
      }
    }

    if (!html) {
      missingHtmlSlides.push(slideNum);
      slideIncomplete = true;
    }

    const hasOversize =
      reasons.has("oversize-image") || reasons.has("css-oversize-image");
    const hasSvgImg = reasons.has("svg-image");
    const hasExternalImg = reasons.has("external-image");
    const hasCssSvgBg = reasons.has("css-svg-background");
    const hasCssBg = reasons.has("css-background-image");
    const hasBlockedMedia = reasons.has("blocked-media");

    if (hasOversize) {
      oversizeImageSlides.push(slideNum);
      omittedImageSet.add(slideNum);
      slideIncomplete = true;
    }
    if (hasSvgImg) {
      svgImageSlides.push(slideNum);
      omittedImageSet.add(slideNum);
      slideIncomplete = true;
    }
    if (hasExternalImg) {
      externalImageSlides.push(slideNum);
      omittedImageSet.add(slideNum);
      slideIncomplete = true;
    }
    if (hasCssSvgBg) {
      cssSvgBgSlides.push(slideNum);
      omittedImageSet.add(slideNum);
      slideIncomplete = true;
    }
    if (hasCssBg) {
      cssBgSlides.push(slideNum);
      omittedImageSet.add(slideNum);
      slideIncomplete = true;
    }
    if (hasBlockedMedia) {
      blockedMediaSlides.push(slideNum);
      slideIncomplete = true;
    }

    if (
      (slide.htmlOmittedImages ?? 0) > 0 &&
      !hasOversize &&
      !hasSvgImg &&
      !hasExternalImg &&
      !hasCssSvgBg &&
      !hasCssBg
    ) {
      oversizeImageSlides.push(slideNum);
      omittedImageSet.add(slideNum);
      slideIncomplete = true;
    }

    if (slide.htmlTruncated === true) {
      truncatedSlides.push(slideNum);
      slideIncomplete = true;
    }
    if (slide.htmlComplete === false) {
      slideIncomplete = true;
    }
    if (slideIncomplete) {
      incompleteSet.add(slideNum);
    }
  });

  const omittedImageSlides = Array.from(omittedImageSet).sort((a, b) => a - b);
  const incompleteSlides = Array.from(incompleteSet).sort((a, b) => a - b);
  const parts: string[] = [];
  if (oversizeImageSlides.length > 0) {
    parts.push(
      `oversize embedded images were omitted on ${formatSlideList(oversizeImageSlides)}`,
    );
  }
  if (svgImageSlides.length > 0) {
    parts.push(
      `SVG images were omitted on ${formatSlideList(svgImageSlides)}`,
    );
  }
  if (externalImageSlides.length > 0) {
    parts.push(
      `blocked external images were omitted on ${formatSlideList(externalImageSlides)}`,
    );
  }
  if (cssSvgBgSlides.length > 0) {
    parts.push(
      `CSS SVG background images were omitted on ${formatSlideList(cssSvgBgSlides)}`,
    );
  }
  if (cssBgSlides.length > 0) {
    parts.push(
      `CSS background images were omitted on ${formatSlideList(cssBgSlides)}`,
    );
  }
  if (blockedMediaSlides.length > 0) {
    parts.push(
      `embedded media elements were omitted on ${formatSlideList(blockedMediaSlides)}`,
    );
  }
  if (truncatedSlides.length > 0) {
    parts.push(
      `preview HTML was truncated on ${formatSlideList(truncatedSlides)}`,
    );
  }
  if (missingHtmlSlides.length > 0) {
    parts.push(
      `rendered slide HTML is missing on ${formatSlideList(missingHtmlSlides)}`,
    );
  }
  if (parts.length === 0 && incompleteSlides.length > 0) {
    parts.push(
      `preview content is incomplete on ${formatSlideList(incompleteSlides)}`,
    );
  }

  return {
    complete: incompleteSlides.length === 0,
    missingHtmlSlides,
    omittedImageSlides,
    truncatedSlides,
    incompleteSlides,
    summary: parts.join("; "),
  };
}

export function buildExportPdfHtml(deck: {
  title: string;
  widthPt: number;
  heightPt: number;
  slides: readonly SlideModel[];
}): string {
  const widthIn = ((deck.widthPt || 960) / 72).toFixed(3);
  const heightIn = ((deck.heightPt || 540) / 72).toFixed(3);
  const pages = deck.slides
    .map((slide, idx) => {
      const content =
        slide.html && slide.html.trim().length > 0
          ? slide.html
          : `<div class="slide" data-slide="${slide.index || idx + 1}"><div class="sl-pdf-fallback"><h1>${escapeHtmlText(
              slide.title || `Slide ${slide.index || idx + 1}`,
            )}</h1></div></div>`;
      return `<section class="sl-pdf-page" data-slide="${slide.index || idx + 1}">${content}</section>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtmlText(deck.title)}</title>
<style>
${slideContentCss}
@page { size: ${widthIn}in ${heightIn}in; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; width: 100%; background: white; }
.sl-pdf-page {
  width: ${widthIn}in;
  height: ${heightIn}in;
  position: relative;
  overflow: hidden;
  page-break-after: always;
  break-after: page;
}
.sl-pdf-page:last-child {
  page-break-after: auto;
  break-after: auto;
}
.sl-pdf-page > .slide {
  width: 100% !important;
  height: 100% !important;
  margin: 0 !important;
}
.sl-pdf-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: system-ui, -apple-system, sans-serif;
  padding: 48pt;
}
</style>
</head>
<body>
${pages}
</body>
</html>`;
}
