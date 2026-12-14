// The brief body pieces (iteration 6, row C-055), as Lens core page components:
//   <BottomLine>One sentence.</BottomLine>   (or frontmatter `bottom_line:`)
//   <StageTrack />                          (frontmatter `stages: [...]`, `stage: …`)
//   <WhatChanged>Markdown…</WhatChanged>
// Inline notes on these blocks are page comments (lane A4, through pageSlots.ts).
// They need no `plugins:` declaration. Lane A5 registers the close brief and decision
// components; it must not register these three tags again.
import type { ReactNode } from "react";
import { stageTrack } from "../projectDocumentModel";
import {
  PAGE_CORE_PROVIDER,
  pageComponentRegistry,
  type PageComponentDefinition,
  type PageComponentRegistry,
  type PageComponentRenderProps,
} from "./registry";

function headerText(value: string | readonly string[] | undefined): string {
  if (value === undefined) return "";
  return Array.isArray(value) ? value.join(", ") : String(value);
}

function BottomLine({ node, page, context }: PageComponentRenderProps) {
  const written = node.props.text || headerText(page.frontmatter.raw.bottom_line);
  let body: ReactNode = null;
  if (node.children.length) body = context.renderChildren(node);
  else if (written) body = <p>{written}</p>;
  return (
    <div className="lens-page-bottomline">
      <span className="lens-page-label">Bottom line</span>
      {body ?? <p className="lens-page-empty-note">No bottom line written yet.</p>}
    </div>
  );
}

function StageTrackBlock({ node, page }: PageComponentRenderProps) {
  const track = stageTrack(page.frontmatter.raw, node.props);
  if (!track) {
    return (
      <div className="lens-page-stage-card">
        <span className="lens-page-label">Where it stands</span>
        <p className="lens-page-empty-note">No stages written. Add stages and stage to the page header.</p>
      </div>
    );
  }
  const { stages, current } = track;
  return (
    <div className="lens-page-stage-card">
      <div className="lens-page-stage-head">
        <span className="lens-page-label">Where it stands</span>
        <span className="lens-page-stage-meta">
          Stage {current + 1} of {stages.length} · {stages[current]}
        </span>
      </div>
      <ol className="lens-page-stage-row" aria-label={`Stage ${current + 1} of ${stages.length}: ${stages[current]}`}>
        {stages.map((stage, index) => (
          <li
            key={`${index}:${stage}`}
            className="lens-page-stage-step"
            data-state={index < current ? "done" : index === current ? "current" : "next"}
            aria-current={index === current ? "step" : undefined}
          >
            <span className="lens-page-stage-bar" aria-hidden="true" />
            <span>{stage}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function WhatChanged({ node, context }: PageComponentRenderProps) {
  return (
    <section className="lens-page-what-changed">
      <h2>{node.props.title || "What changed"}</h2>
      {node.children.length ? context.renderChildren(node) : <p className="lens-page-empty-note">Nothing written yet.</p>}
    </section>
  );
}

export const BRIEF_BODY_COMPONENTS: readonly PageComponentDefinition[] = [
  {
    id: "lens-core.bottom-line",
    tag: "BottomLine",
    provider: PAGE_CORE_PROVIDER,
    label: "Bottom line",
    group: "Lens core",
    mode: "read",
    props: [{ name: "text", type: "string", label: "Text", description: "Used when the tag has no text inside." }],
    render: BottomLine,
    insertTemplate: "<BottomLine>\n  Summarize the outcome in one sentence.\n</BottomLine>",
  },
  {
    id: "lens-core.stage-track",
    tag: "StageTrack",
    provider: PAGE_CORE_PROVIDER,
    label: "Stage tracker",
    group: "Lens core",
    mode: "read",
    props: [
      { name: "stages", type: "string", label: "Stages", description: "Comma-separated; defaults to the header's stages." },
      { name: "current", type: "string", label: "Current stage", description: "A stage name or number; defaults to the header's stage." },
    ],
    render: StageTrackBlock,
    insertTemplate: "<StageTrack />",
  },
  {
    id: "lens-core.what-changed",
    tag: "WhatChanged",
    provider: PAGE_CORE_PROVIDER,
    label: "What changed",
    group: "Lens core",
    mode: "read",
    props: [{ name: "title", type: "string", label: "Heading" }],
    render: WhatChanged,
    insertTemplate: "<WhatChanged>\n  What is different since the last version.\n</WhatChanged>",
  },
];

/** Register the brief body pieces; a tag already registered is left alone. */
export function registerBriefBodyComponents(registry: PageComponentRegistry = pageComponentRegistry): () => void {
  const undo = BRIEF_BODY_COMPONENTS.filter((definition) => !registry.get(definition.tag)).map((definition) =>
    registry.register(definition),
  );
  return () => undo.forEach((unregister) => unregister());
}
