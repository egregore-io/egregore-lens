// Nerve Center page format (iteration 6, T-808): the shared types every lane reads.
//
// A page is a Markdown file with a YAML-ish frontmatter block and component tags in
// the body (v27, index-v27.html around line 5561):
//
//   ---
//   template: plan
//   author: trisha
//   plugins: [action-board, nexus]
//   ---
//
//   # Project plan
//
//   <BottomLine />
//   <Ticket id="T-603" />
//   <Decision id="D-112" />
//
// Pages stay `.md` with component tags; they are not compiled MDX. A tag is looked up
// in the page component registry (../pageComponents/registry.ts). Lane A3 owns the
// parser that turns source into a ParsedPage; this file is types only plus the parse
// signature A3 implements.

/** 1-based, inclusive source lines. Comments anchor to these (subject `file`, startLine/endLine). */
export type PageSourceRange = Readonly<{
  startLine: number;
  endLine: number;
}>;

/**
 * The frontmatter as written. Known keys are typed; every other key is kept as written
 * (a list value is an array), matching ProjectDocSummary.header.
 */
export type PageFrontmatter = Readonly<{
  /** The page title (single source of truth when written in frontmatter). */
  title?: string;
  /** The template the page was made from, e.g. "plan" or "report-24h". */
  template?: string;
  /** Who wrote it. Only a fallback for the file owner chip; never shown as an "author" field. */
  author?: string;
  /** Owner as written in the header. The file owner chip wins when the file has one. */
  owner?: string;
  /** Plugin ids whose components this page may use (the insert palette is filtered by it). */
  plugins: readonly string[];
  /** A report's window as written, e.g. "2026-12-01T08:00 / 2026-12-02T08:00". */
  range?: string;
  /** The section id the page belongs to (see ../sections.ts), e.g. "briefs" or "specs". */
  section?: string;
  /** Every key as written, in order, including the known ones above. */
  raw: Readonly<Record<string, string | readonly string[]>>;
}>;

/** Props as written on the tag. A bare attribute (`allowNote`) is the string "true". */
export type PageComponentProps = Readonly<Record<string, string>>;

/** A run of plain Markdown between component tags, rendered by the Markdown renderer. */
export type PageMarkdownNode = Readonly<{
  type: "markdown";
  /** The Markdown source of this block, verbatim. */
  markdown: string;
  range: PageSourceRange;
}>;

/** One component tag, e.g. `<TicketClose id="T-603" allowNote>…</TicketClose>`. */
export type PageComponentNode = Readonly<{
  type: "component";
  /** The tag name as written, e.g. "TicketClose". Looked up with getPageComponent(tag). */
  tag: string;
  props: PageComponentProps;
  /** Nested nodes (`<MessagePM />` inside `<TicketClose>`); empty for a self-closing tag. */
  children: readonly PageNode[];
  /** Lines of the whole tag, opening to closing. */
  range: PageSourceRange;
  /** True for `<Tag />`. */
  selfClosing: boolean;
}>;

export type PageNode = PageMarkdownNode | PageComponentNode;

/** A page read from source. */
export type ParsedPage = Readonly<{
  frontmatter: PageFrontmatter;
  /** Top-level nodes in source order. */
  nodes: readonly PageNode[];
  /** The page title: front matter `title:` when written, else the first `# ` heading in the body. */
  title?: string;
  /** Line where the body starts (after the frontmatter's closing `---`). */
  bodyStartLine: number;
}>;

export type PageParseErrorCode =
  | "frontmatter-unclosed"
  | "frontmatter-invalid"
  | "title-mismatch"
  | "title-invalid"
  | "heading-invalid"
  | "decision-in-list"
  | "tag-unclosed"
  | "tag-mismatched"
  | "tag-invalid-props";

/** A problem in the source. Parsing still returns the best page it can. */
export type PageParseError = Readonly<{
  code: PageParseErrorCode;
  message: string;
  range: PageSourceRange;
}>;

export type PageParseResult = Readonly<{
  page: ParsedPage;
  /** Empty when the source parsed cleanly. */
  errors: readonly PageParseError[];
}>;

/**
 * Parse a page's source. Lane A3 implements this in ./parse.ts with this exact
 * signature; until then nothing calls it.
 */
export type ParsePage = (source: string) => PageParseResult;
