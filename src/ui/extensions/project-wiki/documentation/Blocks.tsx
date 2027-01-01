import { Fragment, Suspense, type ReactNode } from "react";
import { FileCode2 } from "lucide-react";
import { Architecture, type ArchitectureDrawing, type Part, type Tone } from "../knowledge/Architecture";
import { CodeBlock } from "../knowledge/LiveExample";
import { Table } from "../knowledge/TokenTables";
import type { Block, Drawn, Words } from "./content";
import { FILMS } from "./films/films";
import { SHELF } from "./shelf";

/** What a page can ask of the window it stands in. */
export type Goes = Readonly<{ toPage(page: string): void; toDocumentation(id: string): void; toFile(file: string): void }>;

const nameOf = (file: string) => file.split("/").slice(-1)[0];
export function FileChip({ file, goes }: { file: string; goes: Goes }) {
  return <button type="button" className="docs-chip" title={file} onClick={() => goes.toFile(file)}><FileCode2 size={14} aria-hidden="true" />{nameOf(file)}</button>;
}

export function Said({ words, goes }: { words: Words; goes: Goes }): ReactNode {
  if (typeof words === "string") return words;
  return words.map((word, at) => <Fragment key={at}>{typeof word === "string" ? word
    : "code" in word ? <code>{word.code}</code>
      : "strong" in word ? <b>{word.strong}</b>
        : "page" in word ? <button type="button" className="docs-chip" onClick={() => goes.toPage(word.page)}>{word.text}</button>
          : <FileChip file={word.file} goes={goes} />}</Fragment>);
}

const SIGNS: Readonly<Record<string, Part["sign"]>> = { person: "person", code: "code", box: "parcel", store: "store", loop: "loop", check: "check", plug: "plug", term: "old", hex: "core", key: "key", split: "split", list: "list", cloud: "far", bell: "bell", clock: "clock", phone: "phone", pipe: "way", win: "window", door: "door", layers: "layers" };
/** A drawing of the pages in the form the Knowledge Base plays. The words of a line stand in the middle of its longest way, or where the page says. */
function asPlayed(drawing: Drawn): ArchitectureDrawing {
  const parts = Object.fromEntries(Object.entries(drawing.parts).map(([id, { sign, tone, ...part }]): [string, Part] => [id, { ...part, sign: SIGNS[sign] ?? "program", tone: tone as Tone | undefined }]));
  return { of: "Nexus itself", height: drawing.height, zones: drawing.zones, parts, ways: drawing.ways, lines: drawing.lines.map(({ shift, ...line }) => {
    const [a, b] = [drawing.parts[line.from], drawing.parts[line.to]], [first, last] = line.sides;
    const end = (part: typeof a, side: string, [x, y]: readonly [number, number]): readonly [number, number] => side === "l" || side === "r"
      ? [part.x + (side === "r" ? part.w : 0) + x, part.y + part.h / 2 + y] : [part.x + part.w / 2 + x, part.y + (side === "b" ? part.h : 0) + y];
    const from = end(a, first, line.out), to = end(b, last, line.in), upright = (side: string) => side === "t" || side === "b";
    const middle = upright(first) && upright(last) ? [(from[0] + to[0]) / 2, line.bend ?? (from[1] + to[1]) / 2]
      : !upright(first) && !upright(last) ? [line.bend ?? (from[0] + to[0]) / 2, (from[1] + to[1]) / 2] : upright(first) ? [from[0], to[1]] : [to[0], from[1]];
    return { ...line, sides: line.sides as ArchitectureDrawing["lines"][number]["sides"], wordAt: [middle[0] + shift[0], middle[1] + shift[1]] as const };
  }) };
}
export function Drawing({ drawing, goes }: { drawing: Drawn; goes: Goes }) {
  return <Architecture drawing={asPlayed(drawing)} more={id => {
    const { files, documentation } = drawing.parts[id], one = SHELF.find(entry => entry.id === documentation);
    if (!files?.length && !one) return null;
    return <p className="docs-chips">{files?.map(file => <FileChip key={file} file={file} goes={goes} />)}
      {one && <button type="button" className="docs-chip" onClick={() => goes.toDocumentation(one.id)}>Open its documentation</button>}</p>;
  }} />;
}

/** The ending tells the colours of the words, the name is what stands above the code. */
const ENDINGS: Readonly<Record<string, string>> = { JavaScript: ".ts", Rust: ".rs", JSON: ".json", Python: ".py", Shell: ".sh", TOML: ".toml", HTTP: ".txt", Code: ".txt" };

export function Blocks({ blocks, drawings, goes }: { blocks: readonly Block[]; drawings: Readonly<Record<string, Drawn>>; goes: Goes }): ReactNode {
  return blocks.map((block, at) => {
    switch (block.kind) {
      case "text": return <p key={at}><Said words={block.words} goes={goes} /></p>;
      case "caption": return <p key={at} className="kb-quiet"><Said words={block.words} goes={goes} /></p>;
      case "quote": return <blockquote key={at}><Said words={block.words} goes={goes} /></blockquote>;
      case "heading": return <h4 key={at}>{block.text}</h4>;
      case "code": return <CodeBlock key={at} name={block.language} ending={ENDINGS[block.language]}>{block.text}</CodeBlock>;
      case "table": {
        const rows = block.rows.map(row => row.map((cell, column) => <Said key={column} words={cell} goes={goes} />));
        return <Table key={at} className={block.head ? "" : "docs-facts"} head={block.head ?? []} rows={rows} />;
      }
      case "list": return <ul key={at} className="kb-checks">{block.items.map((item, index) => <li key={index}><Said words={item} goes={goes} /></li>)}</ul>;
      case "steps": return <ol key={at} className="docs-steps">{block.steps.map((step, index) => <li key={index}><h4>{step.title}</h4><Blocks blocks={step.blocks} drawings={drawings} goes={goes} /></li>)}</ol>;
      case "drawing": return drawings[block.id] ? <Drawing key={at} drawing={drawings[block.id]} goes={goes} /> : null;
      case "film": {
        const Film = FILMS[block.id as keyof typeof FILMS];
        return Film ? <Suspense key={at} fallback={<div className="docs-film-comes" />}><Film /></Suspense> : null;
      }
    }
  });
}
