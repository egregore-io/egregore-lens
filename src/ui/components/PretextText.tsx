import {
  createElement,
  isValidElement,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import "./pretext-text.css";
import {
  fitPretextSingleLine,
  wrapPretextLines,
  type PretextTextMetrics,
  type PretextTextMode,
} from "@/lib/pretextText";
import { recordPerfTrace } from "@/ui/dev/perfTrace";
import {
  isPanelDragActive,
  subscribePanelDragActive,
} from "@/ui/workbench/routing/panelDragSignals";

type PretextTextElement = "span" | "div" | "p" | "pre";

type PretextTextProps = Omit<HTMLAttributes<HTMLElement>, "children"> & {
  as?: PretextTextElement;
  children?: ReactNode;
  text?: string;
  mode?: PretextTextMode;
  maxLines?: number;
  marker?: string;
  trailing?: ReactNode;
};

export function PretextText({
  as = "span",
  children,
  text,
  mode = "fit",
  maxLines,
  marker,
  trailing,
  className,
  title,
  ...props
}: PretextTextProps) {
  const ref = useRef<HTMLElement>(null);
  const [metrics, setMetrics] = useState<PretextTextMetrics | null>(null);
  const content = text ?? extractPlainText(children);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    let frameId: number | null = null;

    const update = () => {
      const startedAt = performance.now();
      const styles = window.getComputedStyle(node);
      const width = resolveLayoutWidth(node);
      const nextMetrics = {
        width,
        font: styles.font || `${styles.fontSize} ${styles.fontFamily}`,
        lineHeight: parseLineHeight(styles.lineHeight, styles.fontSize),
        letterSpacing: parseCssPx(styles.letterSpacing),
        whiteSpace: styles.whiteSpace === "pre-wrap" ? "pre-wrap" : "normal",
        wordBreak: styles.wordBreak === "keep-all" ? "keep-all" : "normal",
      } satisfies PretextTextMetrics;
      setMetrics((previous) =>
        previous && pretextTextMetricsEqual(previous, nextMetrics)
          ? previous
          : nextMetrics,
      );
      recordPerfTrace(`pretextText.${mode}.measure`, performance.now() - startedAt, {
        width: Math.round(width),
        chars: content?.length ?? 0,
      });
    };

    let pendingAfterDrag = false;

    const scheduleUpdate = () => {
      if (isPanelDragActive()) {
        pendingAfterDrag = true;
        return;
      }
      if (frameId != null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        if (isPanelDragActive()) {
          pendingAfterDrag = true;
          return;
        }
        update();
      });
    };

    update();
    const observer = new ResizeObserver(scheduleUpdate);
    observer.observe(node.parentElement ?? node);
    const unsubDrag = subscribePanelDragActive((active) => {
      if (!active && pendingAfterDrag) {
        pendingAfterDrag = false;
        scheduleUpdate();
      }
    });
    return () => {
      if (frameId != null) window.cancelAnimationFrame(frameId);
      observer.disconnect();
      unsubDrag();
    };
  }, []);

  const rendered = useMemo(() => {
    const startedAt = performance.now();
    if (content == null || !metrics) return children;
    if (mode === "fit") {
      const fitted = fitPretextSingleLine(content, metrics.font, metrics.width, {
        marker,
        letterSpacing: metrics.letterSpacing,
        wordBreak: metrics.wordBreak,
      });
      recordPerfTrace("pretextText.fit.layout", performance.now() - startedAt, {
        width: Math.round(metrics.width),
        chars: content.length,
      });
      return fitted;
    }

    const lines = wrapPretextLines(content, metrics, maxLines, marker);
    recordPerfTrace("pretextText.wrap.layout", performance.now() - startedAt, {
      width: Math.round(metrics.width),
      chars: content.length,
      lines: lines.length,
    });
    return lines.map((line, index) => (
      <span key={`${index}-${line.text}`} className="pretext-text-line">
        {line.text || "\u00a0"}
        {index === lines.length - 1 ? trailing : null}
      </span>
    ));
  }, [children, content, marker, maxLines, metrics, mode, trailing]);

  const baseClassName =
    mode === "fit"
      ? "pretext-text-fit"
      : "pretext-text-wrap";

  return createElement(
    as,
    {
      ...props,
      ref,
      className: `${baseClassName} ${className ?? ""}`,
      title: title ?? content ?? undefined,
    },
    rendered,
  );
}

function extractPlainText(children: ReactNode): string | null {
  if (typeof children === "string") return children;
  if (typeof children === "number") return String(children);
  if (Array.isArray(children)) {
    let out = "";
    for (const child of children) {
      const text = extractPlainText(child);
      if (text == null) return null;
      out += text;
    }
    return out;
  }
  if (children == null || typeof children === "boolean") return "";
  if (isValidElement(children)) return null;
  return null;
}

function parseCssPx(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pretextTextMetricsEqual(
  a: PretextTextMetrics,
  b: PretextTextMetrics,
): boolean {
  return (
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.lineHeight - b.lineHeight) < 0.1 &&
    Math.abs(a.letterSpacing - b.letterSpacing) < 0.1 &&
    a.font === b.font &&
    a.whiteSpace === b.whiteSpace &&
    a.wordBreak === b.wordBreak
  );
}

function parseLineHeight(lineHeight: string, fontSize: string): number {
  if (lineHeight === "normal") return parseCssPx(fontSize) * 1.2;
  return parseCssPx(lineHeight);
}

function resolveLayoutWidth(node: HTMLElement): number {
  const ownWidth = usableWidth(node);
  if (ownWidth > 8) return ownWidth;

  let parent = node.parentElement;
  while (parent) {
    const parentWidth = usableWidth(parent);
    if (parentWidth > 8) return parentWidth;
    parent = parent.parentElement;
  }

  return Math.max(1, ownWidth);
}

function usableWidth(node: HTMLElement): number {
  const rectWidth = node.getBoundingClientRect().width;
  const rawWidth = node.clientWidth || rectWidth;
  if (!Number.isFinite(rawWidth)) return 0;

  const styles = window.getComputedStyle(node);
  const paddingX = parseCssPx(styles.paddingLeft) + parseCssPx(styles.paddingRight);
  return Math.max(0, rawWidth - paddingX);
}
