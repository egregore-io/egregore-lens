/** What a documentation is made of. The pages are data; how they look is decided in one place, DocumentationPage. */
export type Word = string | Readonly<{ code: string }> | Readonly<{ strong: string }> | Readonly<{ page: string; text: string }> | Readonly<{ file: string }>;
export type Words = string | readonly Word[];
export type Block =
  | Readonly<{ kind: "text" | "caption" | "quote"; words: Words }>
  | Readonly<{ kind: "heading"; text: string }>
  | Readonly<{ kind: "code"; language: string; text: string }>
  | Readonly<{ kind: "table"; head: readonly string[] | null; rows: readonly (readonly Words[])[] }>
  | Readonly<{ kind: "list"; items: readonly Words[] }>
  | Readonly<{ kind: "steps"; steps: readonly Readonly<{ title: string; blocks: readonly Block[] }>[] }>
  | Readonly<{ kind: "drawing" | "film"; id: string }>;
export type DocumentationPage = Readonly<{
  id: string; documentation: string; name: string; title: string; lead: string;
  parts: readonly Readonly<{ id: string; title: string; blocks: readonly Block[] }>[];
}>;

type Pair = readonly [number, number];
export type DrawnPart = Readonly<{
  name: string; note?: string; sign: string; tone?: "yours" | "agent" | "plugin" | "kept" | "check" | "outside"; main?: boolean; dashed?: boolean; holds?: readonly string[];
  x: number; y: number; w: number; h: number; says: string; files?: readonly string[]; documentation?: string;
}>;
export type Drawn = Readonly<{
  says: string; height: number;
  zones: readonly Readonly<{ name: string; x: number; y: number; w: number; h: number }>[];
  parts: Readonly<Record<string, DrawnPart>>;
  lines: readonly Readonly<{ from: string; to: string; word?: string; sides: string; bend?: number; out: Pair; in: Pair; shift: Pair; dashed?: boolean }>[];
  ways: readonly Readonly<{ name: string; steps: readonly (readonly [part: string, does: string, carries: string])[] }>[];
}>;
export type Content = Readonly<{ pages: readonly DocumentationPage[]; drawings: Readonly<Record<string, Drawn>> }>;
/** A piece of a source file: the lines around the place that is meant. */
export type SourceFile = Readonly<{ from: number; at: number; long: number; lines: readonly string[]; whole: number; commit: string }>;

/** `id: null` stands for a page nobody has written yet. */
export type ListedPage = Readonly<{ id: string | null; name: string; questions: readonly string[] }>;
export type Listed = Readonly<{
  id: string; name: string; repository: string; says: string; version?: string;
  groups: readonly Readonly<{ name: string | null; pages: readonly ListedPage[] }>[];
}>;
export const pagesOf = (one: Listed): ListedPage[] => one.groups.flatMap(group => group.pages);
export const isWritten = (one: Listed): boolean => pagesOf(one).some(page => page.id);

const plain = (words: Words): string => typeof words === "string" ? words : words.map(word => typeof word === "string" ? word
  : "code" in word ? `\`${word.code}\`` : "strong" in word ? word.strong : "page" in word ? word.text : `\`${word.file}\``).join("");
const drawnAsText = (drawing: Drawn): string => [
  ...Object.values(drawing.parts).map(part => `- ${part.name}: ${part.says}`),
  ...drawing.lines.map(line => `${drawing.parts[line.from].name} -> ${drawing.parts[line.to].name}${line.word ? `: ${line.word}` : ""}`),
  ...drawing.ways.flatMap(way => [`${way.name}:`, ...way.steps.map(([part, does], at) => `${at + 1}. ${drawing.parts[part].name} ${does}`)]),
].join("\n");

/** The page as plain text with headings, to hand it to an agent. A drawing is told in words. */
export function pageAsText(page: DocumentationPage, drawings: Content["drawings"]): string {
  const told = (block: Block): string => {
    switch (block.kind) {
      case "text": case "caption": return plain(block.words);
      case "quote": return `> ${plain(block.words)}`;
      case "heading": return `### ${block.text}`;
      case "code": return `\`\`\`${block.language.toLowerCase()}\n${block.text}\n\`\`\``;
      case "list": return block.items.map(item => `- ${plain(item)}`).join("\n");
      case "steps": return block.steps.map((step, at) => `${at + 1}. ${step.title}\n${step.blocks.map(told).join("\n")}`).join("\n");
      case "table": return [...(block.head ? [block.head] : []), ...block.rows].map(row => `| ${row.map(cell => plain(cell)).join(" | ")} |`).join("\n");
      case "drawing": return drawings[block.id] ? drawnAsText(drawings[block.id]) : "";
      case "film": return "";
    }
  };
  return [`# ${page.title}`, page.lead, ...page.parts.flatMap(part => [`## ${part.title}`, ...part.blocks.map(told)])].filter(Boolean).join("\n\n") + "\n";
}
