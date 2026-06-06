import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { marked, type Token, type Tokens } from "marked";
import {
  layoutWithLines,
  measureLineStats,
  measureNaturalWidth,
  prepareWithSegments,
  type LayoutLine,
  type PreparedTextWithSegments,
} from "@chenglou/pretext";
import {
  materializeRichInlineLineRange,
  measureRichInlineStats,
  prepareRichInline,
  walkRichInlineLineRanges,
  type PreparedRichInline,
} from "@chenglou/pretext/rich-inline";
import { recordPerfTrace } from "@/ui/dev/perfTrace";

const BLOCK_GAP = 12;
const RICH_BLOCK_GAP = 2;
const HARD_BREAK_GAP = 4;
const LIST_ITEM_GAP = 4;
const LIST_NESTING_INDENT = 18;
const BLOCKQUOTE_INDENT = 18;
const LIST_MARKER_GAP = 10;
const RAIL_OFFSET = 5;
const BODY_LINE_HEIGHT = 24;
const HEADING_ONE_LINE_HEIGHT = 30;
const HEADING_TWO_LINE_HEIGHT = 27;
const CODE_LINE_HEIGHT = 20;
const CODE_BLOCK_PADDING_X = 12;
const CODE_BLOCK_PADDING_Y = 9;
const RULE_HEIGHT = 18;
const INLINE_CODE_EXTRA_WIDTH = 12;
const IMAGE_EXTRA_WIDTH = 14;
const MARKDOWN_BOTTOM_PAD = 2;

const SANS_FAMILY =
  'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const SERIF_FAMILY = '"Iowan Old Style", Georgia, "Times New Roman", serif';
const MONO_FAMILY =
  '"SF Mono", "SFMono-Regular", ui-monospace, Menlo, Monaco, Consolas, monospace';
const DEFAULT_BODY_FONT_SIZE = 15;
const DEFAULT_CODE_FONT_SIZE = 13;

type PretextMarkdownMetrics = {
  bodyFontSize: number;
  bodyLineHeight: number;
  codeFont: string;
  codeFontSize: number;
  codeLineHeight: number;
  headingOneFontSize: number;
  headingOneLineHeight: number;
  headingTwoFontSize: number;
  headingTwoLineHeight: number;
  imageFont: string;
  key: string;
  markerFont: string;
  monoFamily: string;
  sansFamily: string;
};

const DEFAULT_MARKDOWN_METRICS = createMarkdownMetrics(
  DEFAULT_BODY_FONT_SIZE,
  DEFAULT_CODE_FONT_SIZE,
  SANS_FAMILY,
  MONO_FAMILY,
);

type InlineVariant = "body" | "heading-1" | "heading-2";

type MarkState = {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  href: string | null;
};

type ParseContext = {
  listDepth: number;
  quoteDepth: number;
};

type InlinePiece = {
  breakMode: "normal" | "never";
  className: string;
  extraWidth: number;
  font: string;
  href: string | null;
  text: string;
};

type PreparedBlockBase = {
  contentLeft: number;
  marginTop: number;
  markerClassName: string | null;
  markerLeft: number | null;
  markerText: string | null;
  quoteRailLefts: number[];
};

type PreparedInlineBlock = PreparedBlockBase & {
  kind: "inline";
  classNames: string[];
  flow: PreparedRichInline;
  hrefs: Array<string | null>;
  lineHeight: number;
};

type PreparedCodeBlock = PreparedBlockBase & {
  kind: "code";
  prepared: PreparedTextWithSegments;
};

type PreparedRuleBlock = PreparedBlockBase & {
  kind: "rule";
  height: number;
};

type PreparedBlock =
  | PreparedInlineBlock
  | PreparedCodeBlock
  | PreparedRuleBlock;

type InlineFragmentLayout = {
  className: string;
  href: string | null;
  leadingGap: number;
  text: string;
};

type BlockFrameBase = {
  contentLeft: number;
  height: number;
  markerClassName: string | null;
  markerLeft: number | null;
  markerText: string | null;
  quoteRailLefts: number[];
  top: number;
};

type InlineBlockLayout = BlockFrameBase & {
  kind: "inline";
  lineHeight: number;
  lines: Array<{ fragments: InlineFragmentLayout[]; width: number }>;
};

type CodeBlockLayout = BlockFrameBase & {
  kind: "code";
  lineHeight: number;
  lines: LayoutLine[];
  width: number;
};

type RuleBlockLayout = BlockFrameBase & {
  kind: "rule";
  width: number;
};

type BlockLayout = InlineBlockLayout | CodeBlockLayout | RuleBlockLayout;

type MarkdownFrame = {
  blocks: BlockLayout[];
  height: number;
  width: number;
};

const EMPTY_MARK_STATE: MarkState = {
  bold: false,
  italic: false,
  strike: false,
  href: null,
};

const markerWidthCache = new Map<string, number>();

function createMarkdownMetrics(
  bodyFontSize: number,
  codeFontSize: number,
  sansFamily: string,
  monoFamily: string,
): PretextMarkdownMetrics {
  const headingOneFontSize = bodyFontSize * 1.4;
  const headingTwoFontSize = bodyFontSize * 1.2;
  const imageFontSize = bodyFontSize * 0.8;
  const markerFontSize = bodyFontSize * 0.8;
  return {
    bodyFontSize,
    bodyLineHeight: Math.ceil(bodyFontSize * (BODY_LINE_HEIGHT / DEFAULT_BODY_FONT_SIZE)),
    codeFont: `500 ${codeFontSize}px ${monoFamily}`,
    codeFontSize,
    codeLineHeight: Math.ceil(codeFontSize * (CODE_LINE_HEIGHT / DEFAULT_CODE_FONT_SIZE)),
    headingOneFontSize,
    headingOneLineHeight: Math.ceil(
      bodyFontSize * (HEADING_ONE_LINE_HEIGHT / DEFAULT_BODY_FONT_SIZE),
    ),
    headingTwoFontSize,
    headingTwoLineHeight: Math.ceil(
      bodyFontSize * (HEADING_TWO_LINE_HEIGHT / DEFAULT_BODY_FONT_SIZE),
    ),
    imageFont: `700 ${imageFontSize}px ${sansFamily}`,
    key: [
      bodyFontSize,
      codeFontSize,
      sansFamily,
      monoFamily,
    ].join("\u0000"),
    markerFont: `600 ${markerFontSize}px ${monoFamily}`,
    monoFamily,
    sansFamily,
  };
}

function readPretextMarkdownMetrics(node?: Element | null): PretextMarkdownMetrics {
  if (typeof document === "undefined") return DEFAULT_MARKDOWN_METRICS;
  const styles = getComputedStyle(node ?? document.documentElement);
  const bodyFontSize = readCssPx(
    styles,
    "--lens-font-chat-size",
    DEFAULT_BODY_FONT_SIZE,
  );
  const codeFontSize = readCssPx(
    styles,
    "--lens-font-code-size",
    DEFAULT_CODE_FONT_SIZE,
  );
  const sansFamily =
    styles.getPropertyValue("--lens-font-chat").trim() ||
    styles.getPropertyValue("--lens-font-ui").trim() ||
    SANS_FAMILY;
  const monoFamily =
    styles.getPropertyValue("--lens-font-code").trim() || MONO_FAMILY;
  return createMarkdownMetrics(bodyFontSize, codeFontSize, sansFamily, monoFamily);
}

function readCssPx(
  styles: CSSStyleDeclaration,
  name: string,
  fallback: number,
): number {
  const value = Number.parseFloat(styles.getPropertyValue(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function PretextMarkdown({
  layoutWidth,
  markdown,
  className,
}: {
  layoutWidth?: number;
  markdown: string;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [metrics, setMetrics] = useState(() => readPretextMarkdownMetrics());
  const [width, setWidth] = useState(0);
  const controlledWidth =
    typeof layoutWidth === "number" && Number.isFinite(layoutWidth) && layoutWidth > 0
      ? layoutWidth
      : null;
  const frameWidth = controlledWidth ?? width;
  const blocks = useMemo(
    () => parseMarkdownBlocks(markdown, metrics),
    [markdown, metrics],
  );

	  useLayoutEffect(() => {
	    const node = ref.current;
	    if (!node) return;
	    let frameId: number | null = null;

	    const update = () => {
	      if (controlledWidth == null) {
	        const nextWidth = usableWidth(node);
	        setWidth((previous) => {
	          if (Math.abs(previous - nextWidth) < 0.5) return previous;
	          recordPerfTrace("pretextMarkdown.widthChange", Math.abs(nextWidth - previous), {
	            from: Math.round(previous),
	            to: Math.round(nextWidth),
	            markdownChars: markdown.length,
	          });
	          return nextWidth;
	        });
	      }
	      const nextMetrics = readPretextMarkdownMetrics(node);
	      setMetrics((previous) => {
	        if (previous.key === nextMetrics.key) return previous;
	        recordPerfTrace("pretextMarkdown.metricsChange", 0, {
	          from: previous.key,
	          to: nextMetrics.key,
	          markdownChars: markdown.length,
	        });
	        return nextMetrics;
	      });
	    };

    const schedule = () => {
      if (frameId != null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        update();
      });
    };

    update();
	    const observer = new ResizeObserver(schedule);
	    observer.observe(node);
	    window.addEventListener("lens:appearance-changed", schedule);
    return () => {
      if (frameId != null) window.cancelAnimationFrame(frameId);
      observer.disconnect();
      window.removeEventListener("lens:appearance-changed", schedule);
    };
	  }, [controlledWidth, markdown.length]);

	  const frame = useMemo(() => {
	    const startedAt = performance.now();
	    const nextFrame = layoutMarkdownFrame(
	      blocks,
	      Math.max(1, frameWidth || 720),
	      metrics,
	    );
	    recordPerfTrace("pretextMarkdown.frame", performance.now() - startedAt, {
	      blocks: blocks.length,
	      height: Math.round(nextFrame.height),
	      width: Math.round(nextFrame.width),
	    });
	    return nextFrame;
	  }, [blocks, frameWidth, metrics]);

  return (
    <div
      ref={ref}
      className={`pretext-markdown-frame w-full min-w-0 ${className ?? ""}`}
      style={{ height: frame.height }}
    >
      {frame.blocks.map((block, index) => renderBlock(block, index))}
    </div>
  );
}

export function measurePretextMarkdownHeight(markdown: string, width: number): number {
  const metrics = readPretextMarkdownMetrics();
  const blocks = parseMarkdownBlocks(markdown, metrics);
  return layoutMarkdownFrame(blocks, Math.max(1, width), metrics).height;
}

function layoutMarkdownFrame(
  blocks: PreparedBlock[],
  width: number,
  metrics: PretextMarkdownMetrics,
): MarkdownFrame {
  const laidOut: BlockLayout[] = [];
  let y = 0;

  for (const block of blocks) {
    y += block.marginTop;
    const layout = layoutBlock(block, width, y, metrics);
    laidOut.push(layout);
    y += layout.height;
  }

  return {
    blocks: laidOut,
    height: Math.max(1, y + MARKDOWN_BOTTOM_PAD),
    width,
  };
}

function layoutBlock(
  block: PreparedBlock,
  width: number,
  top: number,
  metrics: PretextMarkdownMetrics,
): BlockLayout {
  switch (block.kind) {
    case "inline": {
      const lineWidth = Math.max(1, width - block.contentLeft);
      const { lineCount } = measureRichInlineStats(block.flow, lineWidth);
      const lines: InlineBlockLayout["lines"] = [];
      walkRichInlineLineRanges(block.flow, lineWidth, (range) => {
        const line = materializeRichInlineLineRange(block.flow, range);
        lines.push({
          width: line.width,
          fragments: line.fragments.map((fragment) => ({
            className: block.classNames[fragment.itemIndex]!,
            href: block.hrefs[fragment.itemIndex] ?? null,
            leadingGap: fragment.gapBefore,
            text: fragment.text,
          })),
        });
      });
      return {
        contentLeft: block.contentLeft,
        height: Math.max(1, lineCount) * block.lineHeight,
        kind: "inline",
        lineHeight: block.lineHeight,
        lines,
        markerClassName: block.markerClassName,
        markerLeft: block.markerLeft,
        markerText: block.markerText,
        quoteRailLefts: block.quoteRailLefts,
        top,
      };
    }
    case "code": {
      const boxWidth = Math.max(1, width - block.contentLeft);
      const innerWidth = Math.max(1, boxWidth - CODE_BLOCK_PADDING_X * 2);
      const { lineCount, maxLineWidth } = measureLineStats(
        block.prepared,
        innerWidth,
      );
      const layout = layoutWithLines(block.prepared, innerWidth, metrics.codeLineHeight);
      return {
        contentLeft: block.contentLeft,
        height:
          Math.max(1, lineCount) * metrics.codeLineHeight +
          CODE_BLOCK_PADDING_Y * 2,
        kind: "code",
        lineHeight: metrics.codeLineHeight,
        lines: layout.lines,
        markerClassName: block.markerClassName,
        markerLeft: block.markerLeft,
        markerText: block.markerText,
        quoteRailLefts: block.quoteRailLefts,
        top,
        width: Math.min(boxWidth, maxLineWidth + CODE_BLOCK_PADDING_X * 2),
      };
    }
    case "rule":
      return {
        contentLeft: block.contentLeft,
        height: block.height,
        kind: "rule",
        markerClassName: block.markerClassName,
        markerLeft: block.markerLeft,
        markerText: block.markerText,
        quoteRailLefts: block.quoteRailLefts,
        top,
        width: Math.max(1, width - block.contentLeft),
      };
  }
}

function renderBlock(block: BlockLayout, index: number): ReactNode {
  switch (block.kind) {
    case "inline":
      return <InlineBlock key={index} block={block} />;
    case "code":
      return <CodeBlock key={index} block={block} />;
    case "rule":
      return <RuleBlock key={index} block={block} />;
  }
}

function InlineBlock({ block }: { block: InlineBlockLayout }) {
  return (
    <div
      className="pretext-md-block"
      style={{ top: block.top, height: block.height }}
    >
      <BlockDecorations block={block} />
      {block.lines.map((line, lineIndex) => (
        <div
          key={lineIndex}
          className="pretext-md-line"
          style={{
            left: block.contentLeft,
            top: lineIndex * block.lineHeight,
            height: block.lineHeight,
          }}
        >
          {line.fragments.map((fragment, fragmentIndex) =>
            renderFragment(fragment, fragmentIndex),
          )}
        </div>
      ))}
    </div>
  );
}

function CodeBlock({ block }: { block: CodeBlockLayout }) {
  return (
    <div
      className="pretext-md-block"
      style={{ top: block.top, height: block.height }}
    >
      <BlockDecorations block={block} />
      <div
        className="pretext-md-code-box"
        style={{
          left: block.contentLeft,
          width: block.width,
          height: block.height,
        }}
      >
        {block.lines.map((line, lineIndex) => (
          <div
            key={lineIndex}
            className="pretext-md-code-line"
            style={{
              left: CODE_BLOCK_PADDING_X,
              top: CODE_BLOCK_PADDING_Y + lineIndex * block.lineHeight,
              height: block.lineHeight,
            }}
          >
            {line.text}
          </div>
        ))}
      </div>
    </div>
  );
}

function RuleBlock({ block }: { block: RuleBlockLayout }) {
  return (
    <div
      className="pretext-md-block"
      style={{ top: block.top, height: block.height }}
    >
      <BlockDecorations block={block} />
      <div
        className="pretext-md-rule"
        style={{
          left: block.contentLeft,
          top: Math.floor(block.height / 2),
          width: block.width,
        }}
      />
    </div>
  );
}

function BlockDecorations({ block }: { block: BlockLayout }) {
  return (
    <>
      {block.quoteRailLefts.map((left, index) => (
        <div key={index} className="pretext-md-quote-rail" style={{ left }} />
      ))}
      {block.markerText && block.markerLeft != null && block.markerClassName && (
        <span
          className={block.markerClassName}
          style={{ left: block.markerLeft, top: markerTop(block) }}
        >
          {block.markerText}
        </span>
      )}
    </>
  );
}

function renderFragment(fragment: InlineFragmentLayout, index: number) {
  const style =
    fragment.leadingGap > 0 ? { marginLeft: fragment.leadingGap } : undefined;
  if (fragment.href) {
    return (
      <a
        key={index}
        href={fragment.href}
        rel="noreferrer"
        target="_blank"
        className={fragment.className}
        style={style}
      >
        {fragment.text}
      </a>
    );
  }
  return (
    <span key={index} className={fragment.className} style={style}>
      {fragment.text}
    </span>
  );
}

function parseMarkdownBlocks(
  markdown: string,
  metrics: PretextMarkdownMetrics,
): PreparedBlock[] {
  const tokens = marked.lexer(markdown, { gfm: true });
  return parseBlockTokens(tokens, { listDepth: 0, quoteDepth: 0 }, metrics);
}

function parseBlockTokens(
  tokens: readonly Token[],
  ctx: ParseContext,
  metrics: PretextMarkdownMetrics,
): PreparedBlock[] {
  const blocks: PreparedBlock[] = [];

  for (const token of tokens) {
    switch (token.type) {
      case "space":
      case "def":
        continue;
      case "paragraph":
        appendBlockGroup(
          blocks,
          buildInlineBlocks(
            (token as Tokens.Paragraph).tokens ?? [],
            "body",
            ctx,
            metrics,
          ),
          BLOCK_GAP,
        );
        continue;
      case "heading": {
        const heading = token as Tokens.Heading;
        appendBlockGroup(
          blocks,
          buildInlineBlocks(
            heading.tokens ?? [],
            headingVariant(heading.depth),
            ctx,
            metrics,
          ),
          BLOCK_GAP + 4,
        );
        continue;
      }
      case "code":
        appendBlockGroup(
          blocks,
          [buildCodeBlock((token as Tokens.Code).text, ctx, metrics)],
          RICH_BLOCK_GAP,
        );
        continue;
      case "list":
        appendBlockGroup(
          blocks,
          buildListBlocks(token as Tokens.List, ctx, metrics),
          BLOCK_GAP,
        );
        continue;
      case "blockquote":
        appendBlockGroup(
          blocks,
          parseBlockTokens((token as Tokens.Blockquote).tokens ?? [], {
            listDepth: ctx.listDepth,
            quoteDepth: ctx.quoteDepth + 1,
          }, metrics),
          RICH_BLOCK_GAP,
        );
        continue;
      case "hr":
        appendBlockGroup(blocks, [buildRuleBlock(ctx)], BLOCK_GAP + 2);
        continue;
      case "table":
        appendBlockGroup(
          blocks,
          [buildCodeBlock(formatTable(token as Tokens.Table), ctx, metrics)],
          RICH_BLOCK_GAP,
        );
        continue;
      case "html": {
        const html = token as Tokens.HTML;
        const text = html.text.trim().length > 0 ? html.text : html.raw;
        appendBlockGroup(blocks, [buildCodeBlock(text, ctx, metrics)], RICH_BLOCK_GAP);
        continue;
      }
      case "text": {
        const textToken = token as Tokens.Text;
        if (textToken.tokens && textToken.tokens.length > 0) {
          appendBlockGroup(
            blocks,
            buildInlineBlocks(textToken.tokens, "body", ctx, metrics),
            BLOCK_GAP,
          );
        } else {
          appendBlockGroup(
            blocks,
            buildPlainTextBlocks(textToken.text, "body", ctx, metrics),
            BLOCK_GAP,
          );
        }
        continue;
      }
      default: {
        const fallback = fallbackTextForToken(token);
        if (fallback) {
          appendBlockGroup(
            blocks,
            buildPlainTextBlocks(fallback, "body", ctx, metrics),
            BLOCK_GAP,
          );
        }
      }
    }
  }

  return blocks;
}

function buildListBlocks(
  token: Tokens.List,
  ctx: ParseContext,
  metrics: PretextMarkdownMetrics,
): PreparedBlock[] {
  const blocks: PreparedBlock[] = [];
  const itemCtx = { listDepth: ctx.listDepth + 1, quoteDepth: ctx.quoteDepth };

  token.items.forEach((item, index) => {
    let itemBlocks = parseBlockTokens(item.tokens, itemCtx, metrics);
    if (itemBlocks.length === 0) {
      itemBlocks = buildPlainTextBlocks(item.text, "body", itemCtx, metrics);
    }
    decorateListItemBlocks(
      itemBlocks,
      resolveListMarkerText(token, item, index),
      resolveListMarkerClassName(token, item),
      metrics,
    );
    appendBlockGroup(blocks, itemBlocks, LIST_ITEM_GAP);
  });

  return blocks;
}

function decorateListItemBlocks(
  blocks: PreparedBlock[],
  markerText: string,
  markerClassName: string,
  metrics: PretextMarkdownMetrics,
): void {
  if (blocks.length === 0) return;

  const markerArea = measureMarkerWidth(markerText, metrics) + LIST_MARKER_GAP;
  for (let index = 0; index < blocks.length; index += 1) {
    blocks[index] = shiftBlock(blocks[index]!, markerArea);
  }

  const first = blocks[0]!;
  blocks[0] = {
    ...first,
    markerClassName,
    markerLeft: first.contentLeft - markerArea,
    markerText,
  };
}

function buildPlainTextBlocks(
  text: string,
  variant: InlineVariant,
  ctx: ParseContext,
  metrics: PretextMarkdownMetrics,
): PreparedBlock[] {
  const piece = createTextPiece(text, EMPTY_MARK_STATE, variant, metrics);
  return piece ? buildPreparedInlineBlocks([[piece]], variant, ctx, metrics) : [];
}

function buildInlineBlocks(
  tokens: readonly Token[],
  variant: InlineVariant,
  ctx: ParseContext,
  metrics: PretextMarkdownMetrics,
): PreparedBlock[] {
  return buildPreparedInlineBlocks(
    collectInlinePieceLines(tokens, variant, metrics),
    variant,
    ctx,
    metrics,
  );
}

function buildPreparedInlineBlocks(
  lines: InlinePiece[][],
  variant: InlineVariant,
  ctx: ParseContext,
  metrics: PretextMarkdownMetrics,
): PreparedBlock[] {
  const blocks: PreparedBlock[] = [];
  for (const line of lines) {
    const block = buildPreparedInlineBlock(line, variant, ctx, metrics);
    if (!block) continue;
    blocks.push({
      ...block,
      marginTop: blocks.length === 0 ? 0 : HARD_BREAK_GAP,
    });
  }
  return blocks;
}

function buildPreparedInlineBlock(
  pieces: InlinePiece[],
  variant: InlineVariant,
  ctx: ParseContext,
  metrics: PretextMarkdownMetrics,
): PreparedInlineBlock | null {
  if (pieces.length === 0) return null;
  return {
    ...createBlockBase(ctx),
    classNames: pieces.map((piece) => piece.className),
    flow: prepareRichInline(
      pieces.map((piece) => ({
        text: piece.text,
        font: piece.font,
        break: piece.breakMode,
        extraWidth: piece.extraWidth,
      })),
    ),
    hrefs: pieces.map((piece) => piece.href),
    kind: "inline",
    lineHeight: lineHeightForVariant(variant, metrics),
  };
}

function buildCodeBlock(
  text: string,
  ctx: ParseContext,
  metrics: PretextMarkdownMetrics,
): PreparedCodeBlock {
  return {
    ...createBlockBase(ctx),
    kind: "code",
    marginTop: 0,
    prepared: prepareWithSegments(stripSingleTrailingNewline(text), metrics.codeFont, {
      whiteSpace: "pre-wrap",
    }),
  };
}

function buildRuleBlock(ctx: ParseContext): PreparedRuleBlock {
  return {
    ...createBlockBase(ctx),
    height: RULE_HEIGHT,
    kind: "rule",
    marginTop: 0,
  };
}

function createBlockBase(ctx: ParseContext): PreparedBlockBase {
  const listIndent = Math.max(0, ctx.listDepth - 1) * LIST_NESTING_INDENT;
  const contentLeft = listIndent + ctx.quoteDepth * BLOCKQUOTE_INDENT;
  const quoteRailLefts: number[] = [];
  for (let depth = 0; depth < ctx.quoteDepth; depth += 1) {
    quoteRailLefts.push(listIndent + depth * BLOCKQUOTE_INDENT + RAIL_OFFSET);
  }
  return {
    contentLeft,
    marginTop: 0,
    markerClassName: null,
    markerLeft: null,
    markerText: null,
    quoteRailLefts,
  };
}

function collectInlinePieceLines(
  tokens: readonly Token[],
  variant: InlineVariant,
  metrics: PretextMarkdownMetrics,
): InlinePiece[][] {
  const lines: InlinePiece[][] = [[]];
  const currentLine = () => lines[lines.length - 1]!;
  const pushBreak = () => lines.push([]);
  const pushPiece = (piece: InlinePiece | null) => {
    if (!piece) return;
    const line = currentLine();
    const previous = line[line.length - 1];
    if (previous && canMergeInlinePieces(previous, piece)) {
      previous.text += piece.text;
      return;
    }
    line.push(piece);
  };

  const walk = (tokenList: readonly Token[], marks: MarkState) => {
    for (const token of tokenList) {
      switch (token.type) {
        case "text": {
          const textToken = token as Tokens.Text;
          if (textToken.tokens && textToken.tokens.length > 0) {
            walk(textToken.tokens, marks);
          } else {
            pushPiece(createTextPiece(textToken.text, marks, variant, metrics));
          }
          break;
        }
        case "escape":
          pushPiece(createTextPiece(
            (token as Tokens.Escape).text,
            marks,
            variant,
            metrics,
          ));
          break;
        case "strong":
          walk((token as Tokens.Strong).tokens ?? [], { ...marks, bold: true });
          break;
        case "em":
          walk((token as Tokens.Em).tokens ?? [], { ...marks, italic: true });
          break;
        case "del":
          walk((token as Tokens.Del).tokens ?? [], { ...marks, strike: true });
          break;
        case "codespan":
          pushPiece(createCodePiece((token as Tokens.Codespan).text, metrics));
          break;
        case "link":
          walk((token as Tokens.Link).tokens ?? [], {
            ...marks,
            href: (token as Tokens.Link).href,
          });
          break;
        case "image": {
          const image = token as Tokens.Image;
          pushPiece(createImagePiece(image.text || image.href, metrics));
          break;
        }
        case "br":
          pushBreak();
          break;
        case "html":
          pushPiece(createTextPiece(
            (token as Tokens.HTML).text,
            marks,
            variant,
            metrics,
          ));
          break;
        default: {
          const fallback = fallbackTextForToken(token);
          if (fallback) {
            pushPiece(createTextPiece(fallback, marks, variant, metrics));
          }
        }
      }
    }
  };

  walk(tokens, EMPTY_MARK_STATE);
  while (lines.length > 0 && lines[lines.length - 1]!.length === 0) {
    lines.pop();
  }
  return lines;
}

function createTextPiece(
  text: string,
  marks: MarkState,
  variant: InlineVariant,
  metrics: PretextMarkdownMetrics,
): InlinePiece | null {
  if (!text) return null;
  return {
    breakMode: "normal",
    className: resolveTextClassName(variant, marks),
    extraWidth: 0,
    font: resolveTextFont(variant, marks, metrics),
    href: marks.href,
    text,
  };
}

function createCodePiece(
  text: string,
  metrics: PretextMarkdownMetrics,
): InlinePiece | null {
  if (!text) return null;
  return {
    breakMode: "normal",
    className: "pretext-md-frag pretext-md-frag-code",
    extraWidth: INLINE_CODE_EXTRA_WIDTH,
    font: `600 ${metrics.codeFontSize}px ${metrics.monoFamily}`,
    href: null,
    text,
  };
}

function createImagePiece(
  text: string,
  metrics: PretextMarkdownMetrics,
): InlinePiece {
  return {
    breakMode: "never",
    className: "pretext-md-frag pretext-md-frag-chip",
    extraWidth: IMAGE_EXTRA_WIDTH,
    font: metrics.imageFont,
    href: null,
    text: text || "image",
  };
}

function canMergeInlinePieces(a: InlinePiece, b: InlinePiece): boolean {
  return (
    a.breakMode === b.breakMode &&
    a.className === b.className &&
    a.extraWidth === b.extraWidth &&
    a.font === b.font &&
    a.href === b.href
  );
}

function resolveTextFont(
  variant: InlineVariant,
  marks: MarkState,
  metrics: PretextMarkdownMetrics,
): string {
  const italic = marks.italic ? "italic " : "";
  switch (variant) {
    case "heading-1":
      return `${italic}${marks.bold ? "800" : "700"} ${metrics.headingOneFontSize}px ${SERIF_FAMILY}`;
    case "heading-2":
      return `${italic}${marks.bold ? "800" : "700"} ${metrics.headingTwoFontSize}px ${SERIF_FAMILY}`;
    case "body":
      if (marks.bold) {
        return `${italic}700 ${metrics.bodyFontSize}px ${metrics.sansFamily}`;
      }
      if (marks.href) {
        return `${italic}500 ${metrics.bodyFontSize}px ${metrics.sansFamily}`;
      }
      return `${italic}400 ${metrics.bodyFontSize}px ${metrics.sansFamily}`;
  }
}

function resolveTextClassName(variant: InlineVariant, marks: MarkState): string {
  const classes = ["pretext-md-frag"];
  if (variant === "heading-1") classes.push("pretext-md-heading-1");
  if (variant === "heading-2") classes.push("pretext-md-heading-2");
  if (variant === "body") classes.push("pretext-md-body");
  if (marks.href) classes.push("pretext-md-link");
  if (marks.bold) classes.push("pretext-md-strong");
  if (marks.italic) classes.push("pretext-md-em");
  if (marks.strike) classes.push("pretext-md-del");
  return classes.join(" ");
}

function headingVariant(depth: number): InlineVariant {
  if (depth <= 1) return "heading-1";
  if (depth === 2) return "heading-2";
  return "body";
}

function lineHeightForVariant(
  variant: InlineVariant,
  metrics: PretextMarkdownMetrics,
): number {
  switch (variant) {
    case "heading-1":
      return metrics.headingOneLineHeight;
    case "heading-2":
      return metrics.headingTwoLineHeight;
    case "body":
      return metrics.bodyLineHeight;
  }
}

function appendBlockGroup(
  target: PreparedBlock[],
  group: PreparedBlock[],
  firstMargin: number,
): void {
  if (group.length === 0) return;
  for (let index = 0; index < group.length; index += 1) {
    const block = group[index]!;
    target.push({
      ...block,
      marginTop: index === 0 ? (target.length === 0 ? 0 : firstMargin) : block.marginTop,
    });
  }
}

function shiftBlock(block: PreparedBlock, delta: number): PreparedBlock {
  return {
    ...block,
    contentLeft: block.contentLeft + delta,
  };
}

function resolveListMarkerText(
  list: Tokens.List,
  item: Tokens.ListItem,
  index: number,
): string {
  if (item.task) return item.checked ? "☑" : "☐";
  if (list.ordered) {
    const start = typeof list.start === "number" ? list.start : 1;
    return `${start + index}.`;
  }
  return "•";
}

function resolveListMarkerClassName(
  list: Tokens.List,
  item: Tokens.ListItem,
): string {
  if (item.task) return "pretext-md-marker pretext-md-marker-task";
  return list.ordered
    ? "pretext-md-marker pretext-md-marker-ordered"
    : "pretext-md-marker pretext-md-marker-bullet";
}

function measureMarkerWidth(
  text: string,
  metrics: PretextMarkdownMetrics,
): number {
  const key = `${metrics.markerFont}\u0000${text}`;
  const cached = markerWidthCache.get(key);
  if (cached !== undefined) return cached;
  const width = measureNaturalWidth(prepareWithSegments(text, metrics.markerFont));
  markerWidthCache.set(key, width);
  return width;
}

function markerTop(block: BlockLayout): number {
  switch (block.kind) {
    case "code":
      return CODE_BLOCK_PADDING_Y;
    case "inline":
      return Math.max(0, Math.round(block.lineHeight * 0.25));
    case "rule":
      return 0;
  }
}

function tableCellText(cell: Tokens.TableCell): string {
  return inlineTokensToPlainText(cell.tokens ?? []);
}

function formatTable(token: Tokens.Table): string {
  const header = token.header.map(tableCellText).join(" | ");
  const divider = token.header.map(() => "---").join(" | ");
  const rows = token.rows.map((row) => row.map(tableCellText).join(" | "));
  return [header, divider, ...rows].join("\n");
}

function inlineTokensToPlainText(tokens: readonly Token[]): string {
  let text = "";
  for (const token of tokens) {
    switch (token.type) {
      case "strong":
      case "em":
      case "del":
      case "link":
        text += inlineTokensToPlainText((token as Tokens.Strong).tokens ?? []);
        break;
      case "codespan":
      case "escape":
      case "text":
      case "html":
        text += (token as Tokens.Text).text;
        break;
      case "br":
        text += "\n";
        break;
      case "image":
        text += (token as Tokens.Image).text;
        break;
      default:
        text += fallbackTextForToken(token);
    }
  }
  return text;
}

function fallbackTextForToken(token: Token): string {
  if ("text" in token && typeof token.text === "string") return token.text;
  return token.raw ?? "";
}

function stripSingleTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function usableWidth(node: HTMLElement): number {
  const rectWidth = node.getBoundingClientRect().width;
  const rawWidth = node.clientWidth || rectWidth;
  if (!Number.isFinite(rawWidth)) return 0;
  const styles = window.getComputedStyle(node);
  const paddingX = parseCssPx(styles.paddingLeft) + parseCssPx(styles.paddingRight);
  return Math.max(0, rawWidth - paddingX);
}

function parseCssPx(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
