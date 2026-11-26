import { useLayoutEffect, useRef } from "react";
import { anchorStyle } from "./reviewGeometry";
import type { FrozenTarget, PageMeasure } from "./ReviewMedia";

export function PdfTextReplacement({
  target,
  page,
  value,
}: {
  target: FrozenTarget;
  page: PageMeasure;
  value: string;
}) {
  const width = target.width * page.width,
    height = target.height * page.height;
  const line = target.lineWidth || width,
    size = target.fontSize || height;
  const ref = useRef<SVGTextElement>(null);
  useLayoutEffect(() => {
    const text = ref.current;
    if (!text) return;
    text.removeAttribute("textLength");
    const actual = text.getComputedTextLength();
    if (actual > line) text.setAttribute("textLength", String(line));
  }, [value, line, size, target.fontFamily, target.fontWeight]);

  return (
    <svg
      className="review-pdf-replacement"
      style={anchorStyle(target)}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
    >
      <g
        transform={`translate(${width / 2} ${height / 2}) rotate(${target.angle || 0})`}
      >
        <text
          ref={ref}
          x={-line / 2}
          y={0}
          dominantBaseline="central"
          fontSize={size}
          fontFamily={target.fontFamily}
          fontWeight={target.fontWeight}
          lengthAdjust="spacingAndGlyphs"
          fill="currentColor"
        >
          {value}
        </text>
      </g>
    </svg>
  );
}
