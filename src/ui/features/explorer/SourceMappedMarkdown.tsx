// The reader's rendered Markdown with each top-level section marked by the
// source lines it came from, for file comments. Same renderer and look as the
// plain preview (the shared Streamdown surface); each section is wrapped in a
// plain element that carries `data-source-start`/`data-source-end` (1-based,
// inclusive) and `data-block-kind`. A wrapper without padding or border lets
// the section's own margins collapse exactly as before.
//
// A Markdown table row is one source line (GFM), so each rendered row also
// carries its line as `data-source-row`: the header row and every body row,
// never the delimiter (it renders nothing), in a list or a quote as well. The
// line comes from the renderer's own position of the row within its section,
// offset by the section's first line. Each Markdown `table` carries its own
// source lines the same way (`data-source-table-start`/`-end`, the delimiter
// included), so a table is told from the quote or list holding it, and a
// table with no body rows still spans its delimiter. An HTML table is not
// marked.
//
// Each list item (`li`, its continuation lines and nested lists included) and
// each paragraph carries its own source lines the same way
// (`data-source-part-start`/`-end`), so one item of a list, or one paragraph
// of a quote or an item, can be commented on by itself. The margin decides
// which of them are sections of their own. Raw HTML is not marked.
import { createContext, isValidElement, useContext, useMemo, type ComponentProps, type ReactNode } from "react";
import { Block, type BlockProps, type ExtraProps } from "streamdown";
import StreamdownMarkdown, {
  type AssistantMarkdownComponents,
} from "@/ui/features/chat/rendering/StreamdownMarkdown";
import type { MarkdownWebLinkTarget } from "@/ui/features/chat/rendering/MarkdownPathLink";
import { ChatMarkdownTable } from "@/ui/features/chat/rendering/ChatMarkdownTable";
import { linkifyBareLocalFilePaths } from "@/ui/features/chat/rendering/MarkdownPathLink";
import { katexMathPlugin } from "@/ui/features/chat/rendering/katexMathPlugin";
import {
  BLOCK_KIND_ATTRIBUTE,
  SOURCE_END_ATTRIBUTE,
  SOURCE_PART_END_ATTRIBUTE,
  SOURCE_PART_START_ATTRIBUTE,
  SOURCE_REVISION_ATTRIBUTE,
  SOURCE_ROW_ATTRIBUTE,
  SOURCE_START_ATTRIBUTE,
  SOURCE_TABLE_END_ATTRIBUTE,
  SOURCE_TABLE_START_ATTRIBUTE,
  sourceRevision,
} from "@/ui/features/comments/fileComments";
import "./markdown/reading.css";
import "@/ui/features/editor/markdown/table.css";
import { ReadingTablesContext } from "./markdown/readingTables";
import { ReadingChecksContext } from "./markdown/useReadingChecks";
import { markdownSourceSpans, type MarkdownSourceSpan } from "./markdownSourceSpans";

export { markdownSourceSpans } from "./markdownSourceSpans";

const Spans = createContext<readonly MarkdownSourceSpan[]>([]);
const Revision = createContext<string>("");
/** The section being rendered, for the lines of its table rows. */
const Section = createContext<NonNullable<MarkdownSourceSpan> | null>(null);

const HTML_ROW = /^<tr[\s>/]/i;
const HTML_TABLE = /^<table[\s>/]/i;
const HTML_ITEM = /^<li[\s>/]/i;
const HTML_PARAGRAPH = /^<p[\s>/]/i;

/** The document lines of a rendered Markdown element, or null for raw HTML and positionless nodes. */
function sourceLines(
  section: NonNullable<MarkdownSourceSpan> | null,
  node: ExtraProps["node"],
  html: RegExp,
): { start: number; end: number } | null {
  const position = node?.position;
  if (!section || section.kind === "html" || !position) return null;
  const offset = position.start.offset;
  if (typeof offset === "number" && html.test(section.content.slice(offset))) return null;
  const start = section.origin + position.start.line - 1;
  const end = section.origin + position.end.line - 1;
  return start >= section.start && end <= section.end && start <= end ? { start, end } : null;
}

/** A rendered table row's document line, or null when it is not one Markdown row. */
function rowLine(section: NonNullable<MarkdownSourceSpan> | null, node: ExtraProps["node"]): number | null {
  const lines = sourceLines(section, node, HTML_ROW);
  return lines && lines.start === lines.end ? lines.start : null;
}

const FILE_TABLE = { className: "lens-md-table", scrollClassName: "lens-md-table-scroll" };

function SourceTable({ node, children, ...props }: ComponentProps<"table"> & ExtraProps) {
  const lines = sourceLines(useContext(Section), node, HTML_TABLE);
  const tables = useContext(ReadingTablesContext);
  const kept = tables && lines ? tables(lines.start) : null;
  const head = node?.children.find((part) => part.type === "element" && part.tagName === "thead");
  const row = head?.type === "element" ? head.children.find((part) => part.type === "element") : undefined;
  const columns = row?.type === "element" ? row.children.filter((cell) => cell.type === "element").length : 0;
  const widths = kept?.length === columns ? kept : null;
  return (
    <ChatMarkdownTable
      {...props}
      box={tables ? FILE_TABLE : undefined}
      data-pulled={widths ? "" : undefined}
      style={widths ? { width: widths.reduce((sum, width) => sum + width, 0) } : undefined}
      {...(lines ? { [SOURCE_TABLE_START_ATTRIBUTE]: lines.start, [SOURCE_TABLE_END_ATTRIBUTE]: lines.end } : {})}
    >
      {widths ? <colgroup>{widths.map((width, at) => <col key={at} style={{ width }} />)}</colgroup> : null}
      {children}
    </ChatMarkdownTable>
  );
}

function SourceRow({ node, children, ...props }: ComponentProps<"tr"> & ExtraProps) {
  const line = rowLine(useContext(Section), node);
  return (
    <tr
      data-streamdown="table-row"
      {...props}
      {...(line === null ? {} : { [SOURCE_ROW_ATTRIBUTE]: line })}
    >
      {children}
    </tr>
  );
}

function partAttributes(lines: { start: number; end: number } | null) {
  return lines ? { [SOURCE_PART_START_ATTRIBUTE]: lines.start, [SOURCE_PART_END_ATTRIBUTE]: lines.end } : {};
}

/** The first line of the list item being rendered, for its check box. */
const ItemLine = createContext<number | null>(null);

/** A list item with its own source lines (Streamdown's item, which styles nothing here). */
function SourceItem({ node, children, ...props }: ComponentProps<"li"> & ExtraProps) {
  const lines = sourceLines(useContext(Section), node, HTML_ITEM);
  return (
    <li data-streamdown="list-item" {...props} {...partAttributes(lines)}>
      <ItemLine.Provider value={lines?.start ?? null}>{children}</ItemLine.Provider>
    </li>
  );
}

/** An item's check box: one that can be ticked where the pane takes it. */
function SourceCheck({ node: _node, ...props }: ComponentProps<"input"> & ExtraProps) {
  const checks = useContext(ReadingChecksContext);
  const line = useContext(ItemLine);
  const box = checks && line !== null && props.type === "checkbox" ? checks.box(line) : null;
  if (!checks || !box || line === null) return <input {...props} />;
  return (
    <input
      type="checkbox"
      className={props.className}
      aria-label={box.words}
      checked={box.checked}
      disabled={checks.reason !== null}
      title={checks.reason ?? undefined}
      onChange={(event) => checks.tick(line, event.currentTarget.checked)}
    />
  );
}

/**
 * A paragraph with its own source lines. As Streamdown's own: a paragraph
 * that is only an image or a code block is drawn without the `p` around it.
 */
function SourceParagraph({ node, children, ...props }: ComponentProps<"p"> & ExtraProps) {
  const lines = sourceLines(useContext(Section), node, HTML_PARAGRAPH);
  const shown = (Array.isArray(children) ? children : [children]).filter((child: ReactNode) => child != null && child !== "");
  if (shown.length === 1 && isValidElement(shown[0])) {
    const only = shown[0].props as { node?: { tagName?: string } } & Record<string, unknown>;
    const tag = only.node?.tagName;
    if (tag === "img" || (tag === "code" && "data-block" in only)) return <>{children}</>;
  }
  return (
    <p {...props} {...partAttributes(lines)}>
      {children}
    </p>
  );
}

const ROW_COMPONENTS: AssistantMarkdownComponents = { table: SourceTable, tr: SourceRow, li: SourceItem, p: SourceParagraph, input: SourceCheck };

function SourceSection(props: BlockProps) {
  const span = useContext(Spans)[props.index];
  const revision = useContext(Revision);
  const rendered = <Block {...props} />;
  if (!span || span.content !== props.content) return rendered;
  return (
    <div
      className="lens-source-block"
      {...{
        [SOURCE_START_ATTRIBUTE]: span.start,
        [SOURCE_END_ATTRIBUTE]: span.end,
        [BLOCK_KIND_ATTRIBUTE]: span.kind,
        ...(revision ? { [SOURCE_REVISION_ATTRIBUTE]: revision } : {}),
      }}
    >
      <Section.Provider value={span}>{rendered}</Section.Provider>
    </div>
  );
}

export function SourceMappedMarkdown({
  markdown,
  documentPath,
  workspaceRoot,
  webLinkTarget = "external",
}: {
  markdown: string;
  documentPath?: string | null;
  workspaceRoot?: string | null;
  webLinkTarget?: MarkdownWebLinkTarget;
}) {
  const spans = useMemo(() => markdownSourceSpans(linkifyBareLocalFilePaths(markdown, { provenance: true })), [markdown]);
  const revision = useMemo(() => sourceRevision(markdown), [markdown]);
  return (
    <Revision.Provider value={revision}>
      <Spans.Provider value={spans}>
        <StreamdownMarkdown
          content={markdown}
          documentPath={documentPath}
          workspaceRoot={workspaceRoot}
          webLinkTarget={webLinkTarget}
          parseIncompleteMarkdown={false}
          highlights
          BlockComponent={SourceSection}
          components={ROW_COMPONENTS}
          plugins={{ math: katexMathPlugin }}
        />
      </Spans.Provider>
    </Revision.Provider>
  );
}
