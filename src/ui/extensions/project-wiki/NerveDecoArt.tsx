import { useId, type CSSProperties } from "react";
import { Picture } from "@/ui/theme-views/Picture";
import sheet from "@/ui/design/projectDeco.svg?raw";
import "./nerveDecoArt.css";

const SECTION_ART_ID: Record<string, string> = {
  plans: "active",
  specs: "nerve",
  briefs: "task",
  reports: "script",
  documents: "backlog",
  rcas: "review",
  decisions: "decision",
};

type UseItem = Readonly<{
  shape: string;
  transform?: string;
  strokeWidth?: string;
}>;

type GroupDef = Readonly<{
  strokeWidth?: string;
  fillNone: boolean;
  transform?: string;
  uses: readonly UseItem[];
}>;

type ParsedSheet = Readonly<{
  paths: Readonly<Record<string, string>>;
  groups: Readonly<Record<string, GroupDef>>;
}>;

const STROKE_WIDTH_ATTR = "stroke" + "-width";

function attr(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
  return match?.[1];
}

function parseSheet(raw: string): ParsedSheet {
  const paths: Record<string, string> = {};
  for (const match of raw.matchAll(/<path\b[^>]*>/g)) {
    const tag = match[0];
    const id = attr(tag, "id");
    const d = attr(tag, "d");
    if (id && d) paths[id] = d;
  }
  const groups: Record<string, GroupDef> = {};
  for (const match of raw.matchAll(/<g\b([^>]*)>([\s\S]*?)<\/g>/g)) {
    const attrs = match[1];
    const inner = match[2];
    const id = attr(attrs, "id");
    if (!id) continue;
    const uses: UseItem[] = [];
    for (const useMatch of inner.matchAll(/<use\b[^>]*>/g)) {
      const useTag = useMatch[0];
      const href = attr(useTag, "href")?.replace(/^#/, "");
      if (!href) continue;
      uses.push({
        shape: href,
        transform: attr(useTag, "transform"),
        strokeWidth: attr(useTag, STROKE_WIDTH_ATTR),
      });
    }
    groups[id] = {
      strokeWidth: attr(attrs, STROKE_WIDTH_ATTR),
      fillNone: attr(attrs, "fill") === "none",
      transform: attr(attrs, "transform"),
      uses,
    };
  }
  return { paths, groups };
}

const SHEET = parseSheet(sheet);

export function sectionArtId(section: string): string {
  return SECTION_ART_ID[section] ?? "page";
}

/**
 * Vector section drawing from `projectDeco.svg`, coloured directly through CSS
 * theme tokens (`--deco-line-*`, `--deco-body-*`) with zero CSS filters.
 */
export function NerveDecoArt(art: { section: string; className?: string; style?: CSSProperties }) {
  return <Picture kind="section" name={art.section} className={art.className}><Sculpture {...art} /></Picture>;
}

function Sculpture({ section, className, style }: { section: string; className?: string; style?: CSSProperties }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const artId = sectionArtId(section);
  const group = SHEET.groups[artId] ?? SHEET.groups.page;
  if (!group) return null;
  const metalId = `ndm-${uid}`;
  const bodyId = `ndb-${uid}`;
  const shapeIds = Array.from(new Set(group.uses.map((item) => item.shape)));
  const shapeRef = (name: string) => `nds-${uid}-${name}`;

  return (
    <svg
      className={className}
      data-deco-art=""
      data-section={section}
      style={style}
      viewBox="-185 -130 370 260"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={metalId} x1="0.02" y1="0" x2="0.94" y2="0.91">
          <stop offset="0" stopColor="var(--deco-line-hi)" />
          <stop offset="0.22" stopColor="var(--deco-line-mid)" />
          <stop offset="0.41" stopColor="var(--deco-line-lo)" />
          <stop offset="0.66" stopColor="var(--deco-line-hi)" />
          <stop offset="0.85" stopColor="var(--deco-line-mid)" />
          <stop offset="1" stopColor="var(--deco-line-lo)" />
        </linearGradient>
        <linearGradient id={bodyId} x1="0.1" y1="0.2" x2="0.9" y2="0.75">
          <stop offset="0" stopColor="var(--deco-body-hi)" />
          <stop offset="0.43" stopColor="var(--deco-body-mid)" />
          <stop offset="1" stopColor="var(--deco-body-lo)" />
        </linearGradient>
        {shapeIds.map((shape) => {
          const d = SHEET.paths[shape];
          return d ? <path key={shape} id={shapeRef(shape)} vectorEffect="non-scaling-stroke" d={d} /> : null;
        })}
      </defs>
      <g
        fill={group.fillNone ? "none" : `url(#${bodyId})`}
        stroke={`url(#${metalId})`}
        strokeWidth={group.strokeWidth}
        transform={group.transform}
      >
        {group.uses.map((item, idx) => (
          <use
            key={idx}
            href={`#${shapeRef(item.shape)}`}
            transform={item.transform}
            strokeWidth={item.strokeWidth}
          />
        ))}
      </g>
    </svg>
  );
}
