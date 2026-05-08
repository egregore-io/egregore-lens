import {
  layoutWithLines,
  measureNaturalWidth,
  prepareWithSegments,
} from "@chenglou/pretext";

export type PretextTextMode = "fit" | "wrap";

export type PretextTextMetrics = {
  width: number;
  font: string;
  lineHeight: number;
  letterSpacing: number;
  whiteSpace: "normal" | "pre-wrap";
  wordBreak: "normal" | "keep-all";
}

type FitSingleLineOptions = {
  marker?: string;
  letterSpacing?: number;
  wordBreak?: "normal" | "keep-all";
}

type MeasureTextOptions = {
  letterSpacing?: number;
  wordBreak?: "normal" | "keep-all";
}

export type PretextWrappedLine = {
  text: string;
  width: number;
}

const widthCache = new Map<string, number>();

export function fitPretextSingleLine(
  text: string,
  font: string,
  maxWidth: number,
  options: FitSingleLineOptions = {},
): string {
  if (!text || maxWidth <= 0 || !Number.isFinite(maxWidth)) return "";

  const marker = options.marker ?? "...";
  const fullWidth = measureTextWidth(text, font, options);
  if (fullWidth <= maxWidth) return text;

  const markerWidth = measureTextWidth(marker, font, options);
  if (markerWidth > maxWidth) return "";

  const units = Array.from(text);
  let lo = 0;
  let hi = units.length;

  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${units.slice(0, mid).join("").trimEnd()}${marker}`;
    if (measureTextWidth(candidate, font, options) <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  return `${units.slice(0, lo).join("").trimEnd()}${marker}`;
}

export function wrapPretextLines(
  text: string,
  metrics: PretextTextMetrics,
  maxLines?: number,
  marker = "...",
): PretextWrappedLine[] {
  if (!text || metrics.width <= 0 || !Number.isFinite(metrics.width)) {
    return [];
  }

  const prepared = prepareWithSegments(text, metrics.font, {
    whiteSpace: metrics.whiteSpace,
    wordBreak: metrics.wordBreak,
    letterSpacing: metrics.letterSpacing,
  });
  const layout = layoutWithLines(prepared, metrics.width, metrics.lineHeight);
  const lines = layout.lines.map((line) => ({
    text: line.text,
    width: line.width,
  }));

  if (maxLines == null || lines.length <= maxLines) return lines;
  if (maxLines <= 0) return [];

  const clipped = lines.slice(0, maxLines);
  const last = clipped[clipped.length - 1];
  if (last) {
    last.text = fitPretextSingleLine(last.text, metrics.font, metrics.width, {
      marker,
      letterSpacing: metrics.letterSpacing,
      wordBreak: metrics.wordBreak,
    });
  }
  return clipped;
}

export function clearPretextTextCache(): void {
  widthCache.clear();
}

export function measurePretextNaturalWidth(
  text: string,
  font: string,
  options: MeasureTextOptions = {},
): number {
  if (!text) return 0;
  return text
    .split(/\r?\n/)
    .reduce(
      (maxWidth, line) => Math.max(maxWidth, measureTextWidth(line, font, options)),
      0,
    );
}

function measureTextWidth(
  text: string,
  font: string,
  options: MeasureTextOptions,
): number {
  const letterSpacing = options.letterSpacing ?? 0;
  const cacheKey = `${font}\u0000${letterSpacing}\u0000${options.wordBreak ?? "normal"}\u0000${text}`;
  const cached = widthCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const prepared = prepareWithSegments(text, font, {
    whiteSpace: "normal",
    wordBreak: options.wordBreak,
    letterSpacing,
  });
  const width = measureNaturalWidth(prepared);
  widthCache.set(cacheKey, width);
  return width;
}
