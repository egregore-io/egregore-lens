import { useEffect, useMemo, useState } from "react";
import { readProjectDoc, type ProjectPassage } from "@/ui/extensions/host";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { Button } from "@/ui/design/primitives";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import type { NerveSearchResult } from "./useNerveSearch";
import { sha256Hex } from "./ProjectPageSource";
import { parsePage } from "./pageFormat/parse";
import { PageSourcePreview } from "./PageSourcePreview";
import { CoverageDoor } from "./CoverageDoor";
import "./DocumentationCoverage.css";

export type Selection = {
  projectId: string; hit: NerveSearchResult; from: HTMLButtonElement; open(): void;
};

function excerpt(source: string, span: ProjectPassage["range"]) {
  const { start_line: start, end_line: end, start_byte, end_byte } = span;
  const bytes = new TextEncoder().encode(source);
  const lines = source.split(/(?<=\n)|(?<=\r)(?!\n)/);
  if (![start, end, start_byte, end_byte].every(Number.isSafeInteger) || start < 1 || end < start ||
    end > lines.length || start_byte < 0 || end_byte > bytes.length || start_byte >= end_byte) return null;
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.slice(start_byte, end_byte));
  if (text !== lines.slice(start - 1, end).join("").replace(/(?:\r\n?|\n)$/, "")) return null;
  return text;
}

export async function readPassage(projectId: string, hit: NerveSearchResult) {
  const anchor = hit.passage;
  if (!anchor || anchor.access_scope_id !== "local-operator" || anchor.source_id !== "project-home" ||
      anchor.audience !== "internal" || !hit.sha256) return null;
  const doc = await readProjectDoc(projectId, hit.kind, hit.slug);
  if (doc.project_id !== projectId || doc.path !== hit.path || doc.slug !== hit.slug || doc.kind !== hit.kind ||
      doc.sha256 !== hit.sha256 || typeof doc.content !== "string" || await sha256Hex(doc.content) !== hit.sha256) return null;
  const section = excerpt(doc.content, anchor.parent_range);
  let text = excerpt(doc.content, anchor.range);
  if (!text || !section || anchor.range.start_byte < anchor.parent_range.start_byte ||
      anchor.range.end_byte > anchor.parent_range.end_byte) return null;
  if (anchor.block_kind === "table_row") {
    // Display the original column labels and delimiter alongside a single row.
    const lines = doc.content.split(/\r\n?|\n/);
    for (let i = anchor.range.start_line - 2; i > 0 && lines[i].trim(); i--) {
      if (lines[i].includes("|") && /^[\s|:-]+$/.test(lines[i]) && /-/.test(lines[i])) {
        text = [lines[i - 1], lines[i], text].join("\n");
        break;
      }
    }
  }
  return { text, section };
}

export function SearchPassage({ selection, close }: { selection: Selection; close(): void }) {
  const { projectId, hit, from } = selection;
  const [expanded, expand] = useState(false);
  const [source, setSource] = useState<Awaited<ReturnType<typeof readPassage>>>();
  useEffect(() => bindModalEscapeDismissal(close), [close]);
  useEffect(() => {
    let live = true;
    void readPassage(projectId, hit).then(value => { if (live) setSource(value); })
      .catch(() => { if (live) setSource(null); });
    return () => { live = false; };
  }, [projectId, hit]);
  const page = useMemo(() => source && parsePage(expanded ? source.section : source.text).page, [source, expanded]);
  if (!hit.passage) return null;
  const anchor = hit.passage;
  const range = expanded ? anchor.parent_range : anchor.range;
  return <DialogFrame title={hit.title} placement="center" panelClassName="lens-nerve-dialog lens-coverage-dialog"
    returnFocusTo={from} onClose={close} closeLabel="Close passage" closeOnOverlayMouseDown>
    <div className="nc-coverage">
      {page ? <>
        <small>{anchor.heading_path.length > 0 && anchor.heading_path.join(" / ") + " · "}
          {range.start_line === range.end_line ? "Line " + range.start_line : "Lines " + range.start_line + "–" + range.end_line}</small>
        <PageSourcePreview key={String(expanded)} label={expanded ? "Section" : "Matching passage"} page={page} />
        <div className="nc-counts">
          {source?.section !== source?.text && <Button size="sm" aria-pressed={expanded} onClick={() => expand(!expanded)}>
            {expanded ? "Show passage" : "Show section"}
          </Button>}
          <CoverageDoor scope={{ project_id: projectId, kind: hit.kind, slug: hit.slug, sha256: hit.sha256 ?? undefined }}/>
        </div>
      </> : source === undefined ? <p role="status">Finding passage…</p>
        : <p role="alert">Could not verify this passage. Search again for the latest version.</p>}
      <Button size="sm" onClick={() => { close(); selection.open(); }}>Open current page</Button>
    </div>
  </DialogFrame>;
}
