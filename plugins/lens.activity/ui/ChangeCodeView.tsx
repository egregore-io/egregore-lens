import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check, ChevronDown, MessageSquare } from "lucide-react";
import type { ChangeDetail, DiffHunk, DiffLine, FileDiff } from "./changesStore";
import { MakerFaces, makerNames } from "./changesParts";
import type { PlacedChangeFileComments, PlacedCodeThread } from "./changeCodeAnchors";

export type CodeSort = "order" | "file";
export type DiffLayout = "unified" | "split";

export type SelectedCodeRange = Readonly<{
  relPath: string;
  startLine: number;
  endLine: number;
}>;

const TOKEN_RE =
  /(\/\/.*$|^\s*#.*$|^\s*\*.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)|\b(fn|let|mut|pub|async|await|if|else|match|return|for|while|in|struct|impl|use|const|function|import|from|export|def|class|self|Some|None|Ok|Err|true|false|null|new|try|catch|type|not|and|or|is)\b/g;

function highlightCode(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      out.push(text.slice(cursor, match.index));
    }
    const cls = match[1] ? "chg-tok-comment" : match[2] ? "chg-tok-string" : "chg-tok-keyword";
    out.push(
      <s key={key++} className={cls}>
        {match[0]}
      </s>,
    );
    cursor = match.index + match[0].length;
    if (match[0].length === 0) {
      TOKEN_RE.lastIndex += 1;
    }
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  return out;
}

function splitIndent(text: string): { indentCh: number; leadChars: number; body: string } {
  let leadChars = 0;
  let indentCh = 0;
  while (leadChars < text.length) {
    const ch = text[leadChars];
    if (ch === " ") {
      indentCh += 1;
      leadChars += 1;
    } else if (ch === "\t") {
      indentCh += 2;
      leadChars += 1;
    } else {
      break;
    }
  }
  return {
    indentCh: Math.min(indentCh, 24),
    leadChars,
    body: text.slice(leadChars),
  };
}

function renderLineText(line: DiffLine, body: string, leadChars: number): ReactNode {
  if (!body) return "\u00a0";
  const span = line.changedSpan;
  if (!span || span[1] <= span[0] || line.kind === "moved_from" || line.kind === "moved_to") {
    return highlightCode(body);
  }
  const start = Math.max(0, span[0] - leadChars);
  const end = Math.max(start, Math.min(body.length, span[1] - leadChars));
  if (end <= start) return highlightCode(body);
  return (
    <>
      {highlightCode(body.slice(0, start))}
      <mark>{body.slice(start, end)}</mark>
      {highlightCode(body.slice(end))}
    </>
  );
}

function lineSign(kind: DiffLine["kind"]): string {
  if (kind === "add") return "+";
  if (kind === "del") return "−";
  return "";
}

function lineNumber(line: DiffLine, side: "both" | "before" | "now"): number | null {
  if (side === "before") return line.oldLine;
  if (side === "now") return line.newLine;
  return line.kind === "del" || line.kind === "moved_from" ? line.oldLine : line.newLine ?? line.oldLine;
}

type SplitPairRow =
  | { kind: "skip" }
  | { kind: "pair"; left: DiffLine | null; right: DiffLine | null };

function buildSplitRows(hunks: readonly DiffHunk[]): readonly SplitPairRow[] {
  const rows: SplitPairRow[] = [];
  hunks.forEach((hunk, hunkIdx) => {
    if (hunkIdx > 0) rows.push({ kind: "skip" });
    let dels: DiffLine[] = [];
    let adds: DiffLine[] = [];
    const flush = () => {
      const count = Math.max(dels.length, adds.length);
      for (let i = 0; i < count; i += 1) {
        rows.push({ kind: "pair", left: dels[i] ?? null, right: adds[i] ?? null });
      }
      dels = [];
      adds = [];
    };
    for (const line of hunk.lines) {
      if (line.kind === "del" || line.kind === "moved_from") {
        dels.push(line);
      } else if (line.kind === "add" || line.kind === "moved_to") {
        adds.push(line);
      } else {
        flush();
        rows.push({ kind: "pair", left: line, right: line });
      }
    }
    flush();
  });
  return rows;
}

export function FileDiffContent({
  file,
  side = "both",
  layout = "unified",
  filterLines,
  comments,
  selectedRange,
  canComment = false,
  onStartLineComment,
  onSelectThread,
  renderAfterLine,
}: {
  file: FileDiff;
  side?: "both" | "before" | "now";
  layout?: DiffLayout;
  filterLines?: (hunks: readonly DiffHunk[]) => readonly DiffHunk[];
  comments?: PlacedChangeFileComments | null;
  selectedRange?: SelectedCodeRange | null;
  canComment?: boolean;
  onStartLineComment?: (file: FileDiff, startLine: number, endLine: number) => void;
  onSelectThread?: (item: PlacedCodeThread) => void;
  renderAfterLine?: (file: FileDiff, lineNumber: number) => ReactNode;
}) {
  const hunks = useMemo(
    () => (filterLines ? filterLines(file.hunks) : file.hunks),
    [file.hunks, filterLines],
  );
  const splitRows = useMemo(
    () => (layout === "split" ? buildSplitRows(hunks) : []),
    [hunks, layout],
  );
  const [dragRange, setDragRange] = useState<{ start: number; end: number } | null>(null);
  const dragRef = useRef<{ start: number; end: number } | null>(null);

  useEffect(() => {
    if (!dragRange) return;
    const handleUp = () => {
      const current = dragRef.current;
      dragRef.current = null;
      setDragRange(null);
      if (current && onStartLineComment) {
        onStartLineComment(
          file,
          Math.min(current.start, current.end),
          Math.max(current.start, current.end),
        );
      }
    };
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
    return () => {
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
    };
  }, [dragRange, file, onStartLineComment]);

  const isCut = Boolean(file.truncated || hunks.some((h) => h.truncated));

  const isLineSelected = (lineNum: number | null): boolean => {
    if (lineNum == null) return false;
    if (dragRange) {
      const lo = Math.min(dragRange.start, dragRange.end);
      const hi = Math.max(dragRange.start, dragRange.end);
      return lineNum >= lo && lineNum <= hi;
    }
    if (selectedRange && selectedRange.relPath === file.path) {
      return lineNum >= selectedRange.startLine && lineNum <= selectedRange.endLine;
    }
    return false;
  };

  if (file.binary) {
    return <div className="chg-fb-empty">Binary file changed.</div>;
  }
  if (hunks.length === 0) {
    return <div className="chg-fb-empty">No line changes to display.</div>;
  }

  const renderThreadMarks = (lineThreads: readonly PlacedCodeThread[]) => {
    if (lineThreads.length === 0 || !onSelectThread) return null;
    return (
      <span className="chg-ln-marks">
        {lineThreads.map((item) => {
          const badgeLabel = [
            `${item.thread.alias} on line ${item.line}`,
            item.note,
            `${item.thread.entryCount} ${item.thread.entryCount === 1 ? "comment" : "comments"}`,
          ]
            .filter(Boolean)
            .join(", ");
          return (
            <button
              key={item.thread.id}
              type="button"
              className={`chg-ln-mark${item.state === "gone" ? " is-gone" : item.state === "moved" || item.state === "edited" ? " is-moved" : ""}`}
              aria-label={badgeLabel}
              title={badgeLabel}
              onClick={() => onSelectThread(item)}
            >
              {item.thread.entryCount}
            </button>
          );
        })}
      </span>
    );
  };

  if (layout === "split") {
    return (
      <>
        <div className="chg-code chg-code-split" data-diff-layout="split">
          <div className="chg-sp">
            {splitRows.map((row, rowIdx) => {
              if (row.kind === "skip") {
                return <div key={`sp-skip-${rowIdx}`} className="chg-skip" aria-hidden="true" />;
              }
              const left = row.left;
              const right = row.right;
              const leftCell = left ? (() => {
                if (left.kind === "moved_from") {
                  return (
                    <div className="chg-ln chg-sp-cell is-away" data-split-side="old">
                      <i>{left.oldLine ?? ""}</i>
                      <span className="chg-ln-code">{left.text}</span>
                    </div>
                  );
                }
                const { indentCh, leadChars, body } = splitIndent(left.text);
                const leftThreads =
                  left.kind === "del" && left.oldLine != null
                    ? comments?.byRemovedLine.get(left.oldLine) ?? []
                    : [];
                return (
                  <div
                    className={`chg-ln chg-sp-cell${left.kind === "del" ? " is-del" : " is-old"}`}
                    data-split-side="old"
                  >
                    <i>{left.oldLine ?? ""}</i>
                    <span
                      className="chg-ln-code"
                      style={{ "--indent-ch": `${indentCh}ch` } as CSSProperties}
                    >
                      {renderLineText(left, body, leadChars)}
                    </span>
                    {renderThreadMarks(leftThreads)}
                  </div>
                );
              })() : (
                <div className="chg-ln chg-sp-cell is-empty" data-split-side="old" aria-hidden="true" />
              );

              const rightCell = right ? (() => {
                const { indentCh, leadChars, body } = splitIndent(right.text);
                const commentableNewLine =
                  canComment &&
                  onStartLineComment &&
                  right.newLine != null &&
                  (right.kind === "context" || right.kind === "add" || right.kind === "moved_to")
                    ? right.newLine
                    : null;
                const rightThreads =
                  right.newLine != null ? comments?.byNewLine.get(right.newLine) ?? [] : [];
                const selected = isLineSelected(commentableNewLine);
                const kindClass =
                  right.kind === "add"
                    ? " is-add"
                    : right.kind === "moved_to"
                      ? " is-mv"
                      : "";
                return (
                  <div
                    className={`chg-ln chg-sp-cell${kindClass}${selected ? " is-sel" : ""}`}
                    data-split-side="new"
                    data-line-number={commentableNewLine ?? undefined}
                    onPointerEnter={() => {
                      if (dragRef.current && commentableNewLine != null) {
                        const updated = { ...dragRef.current, end: commentableNewLine };
                        dragRef.current = updated;
                        setDragRange(updated);
                      }
                    }}
                  >
                    <i
                      className={commentableNewLine != null ? "is-pick" : undefined}
                      onPointerDown={
                        commentableNewLine != null
                          ? (event) => {
                              if (event.button !== 0) return;
                              event.preventDefault();
                              const next = { start: commentableNewLine, end: commentableNewLine };
                              dragRef.current = next;
                              setDragRange(next);
                            }
                          : undefined
                      }
                    >
                      {right.newLine ?? ""}
                    </i>
                    <span
                      className="chg-ln-code"
                      style={{ "--indent-ch": `${indentCh}ch` } as CSSProperties}
                    >
                      {renderLineText(right, body, leadChars)}
                    </span>
                    {commentableNewLine != null ? (
                      <button
                        type="button"
                        className="chg-ln-add"
                        aria-label={`Comment on line ${commentableNewLine} of ${file.name}`}
                        title={`Comment on line ${commentableNewLine}`}
                        onClick={() => onStartLineComment!(file, commentableNewLine, commentableNewLine)}
                      >
                        +
                      </button>
                    ) : null}
                    {renderThreadMarks(rightThreads)}
                  </div>
                );
              })() : (
                <div className="chg-ln chg-sp-cell is-empty" data-split-side="new" aria-hidden="true" />
              );

              return (
                <Fragment key={`sp-row-${rowIdx}`}>
                  {leftCell}
                  {rightCell}
                </Fragment>
              );
            })}
          </div>
        </div>
        {isCut ? <div className="chg-fb-cut">The rest of this file is not shown</div> : null}
      </>
    );
  }

  return (
    <>
      <div className="chg-code" data-diff-layout="unified">
        <div className="chg-cw">
          {hunks.map((hunk, hunkIdx) => (
            <Fragment key={`${hunk.oldStart}-${hunk.newStart}-${hunkIdx}`}>
              {hunkIdx > 0 ? <div className="chg-skip" aria-hidden="true" /> : null}
              {hunk.lines.map((line, lineIdx) => {
                const num = lineNumber(line, side);
                if (line.kind === "moved_from") {
                  return (
                    <div key={`mf-${hunkIdx}-${lineIdx}`} className="chg-ln is-away">
                      <i>{num ?? ""}</i>
                      <u />
                      <span>{line.text}</span>
                    </div>
                  );
                }
                const commentableNewLine =
                  side !== "before" &&
                  canComment &&
                  onStartLineComment &&
                  (line.kind === "context" || line.kind === "add" || line.kind === "moved_to") &&
                  line.newLine != null
                    ? line.newLine
                    : null;
                const lineThreads =
                  line.kind === "del"
                    ? line.oldLine != null
                      ? comments?.byRemovedLine.get(line.oldLine) ?? []
                      : []
                    : line.newLine != null
                      ? comments?.byNewLine.get(line.newLine) ?? []
                      : [];
                const selected = isLineSelected(commentableNewLine);
                const kindClass =
                  line.kind === "add"
                    ? " is-add"
                    : line.kind === "del"
                      ? " is-del"
                      : line.kind === "moved_to"
                        ? " is-mv"
                        : "";
                const { indentCh, leadChars, body } = splitIndent(line.text);
                const afterLine =
                  renderAfterLine && line.kind !== "del" && line.newLine != null
                    ? renderAfterLine(file, line.newLine)
                    : null;
                return (
                  <Fragment key={`ln-${hunkIdx}-${lineIdx}`}>
                    <div
                      className={`chg-ln${kindClass}${selected ? " is-sel" : ""}`}
                      data-line-number={commentableNewLine ?? undefined}
                      onPointerEnter={() => {
                        if (dragRef.current && commentableNewLine != null) {
                          const updated = { ...dragRef.current, end: commentableNewLine };
                          dragRef.current = updated;
                          setDragRange(updated);
                        }
                      }}
                    >
                      <i
                        className={commentableNewLine != null ? "is-pick" : undefined}
                        onPointerDown={
                          commentableNewLine != null
                            ? (event) => {
                                if (event.button !== 0) return;
                                event.preventDefault();
                                const next = { start: commentableNewLine, end: commentableNewLine };
                                dragRef.current = next;
                                setDragRange(next);
                              }
                            : undefined
                        }
                      >
                        {num ?? ""}
                      </i>
                      <u aria-hidden="true">{lineSign(line.kind)}</u>
                      <span
                        className="chg-ln-code"
                        style={{ "--indent-ch": `${indentCh}ch` } as CSSProperties}
                      >
                        {renderLineText(line, body, leadChars)}
                      </span>
                      {commentableNewLine != null ? (
                        <button
                          type="button"
                          className="chg-ln-add"
                          aria-label={`Comment on line ${commentableNewLine} of ${file.name}`}
                          title={`Comment on line ${commentableNewLine}`}
                          onClick={() => onStartLineComment!(file, commentableNewLine, commentableNewLine)}
                        >
                          +
                        </button>
                      ) : null}
                      {renderThreadMarks(lineThreads)}
                    </div>
                    {afterLine}
                  </Fragment>
                );
              })}
            </Fragment>
          ))}
        </div>
      </div>
      {isCut ? <div className="chg-fb-cut">The rest of this file is not shown</div> : null}
    </>
  );
}

export function FileDiffBox({
  file,
  boxId,
  folded,
  onToggleFold,
  side = "both",
  layout = "unified",
  headerStyle = "read",
  additions,
  deletions,
  filterLines,
  comments,
  selectedRange,
  canComment = false,
  onStartLineComment,
  onSelectThread,
  renderAfterLine,
}: {
  file: FileDiff;
  boxId: string;
  folded: boolean;
  onToggleFold: (boxId: string) => void;
  side?: "both" | "before" | "now";
  layout?: DiffLayout;
  headerStyle?: "read" | "toggle";
  additions?: number | null;
  deletions?: number | null;
  filterLines?: (hunks: readonly DiffHunk[]) => readonly DiffHunk[];
  comments?: PlacedChangeFileComments | null;
  selectedRange?: SelectedCodeRange | null;
  canComment?: boolean;
  onStartLineComment?: (file: FileDiff, startLine: number, endLine: number) => void;
  onSelectThread?: (item: PlacedCodeThread) => void;
  renderAfterLine?: (file: FileDiff, lineNumber: number) => ReactNode;
}) {
  const rightMeta = file.binary
    ? "binary"
    : file.movedLines > 0 && side === "both"
      ? `${file.movedLines} lines only moved`
      : file.isTest
        ? "test"
        : "";

  const unanchored = comments?.unanchored ?? [];

  const showToggleCounts =
    !file.binary &&
    ((additions ?? 0) > 0 || (deletions ?? 0) > 0);

  return (
    <section
      className={`chg-fb${folded ? " is-folded" : ""}${headerStyle === "toggle" ? " is-toggle" : ""}`}
      data-file-path={file.path}
      data-box={boxId}
    >
      <header>
        {headerStyle === "toggle" ? (
          <button
            type="button"
            className="chg-tw"
            aria-expanded={!folded}
            aria-label={`Show or hide ${file.name}`}
            onClick={() => onToggleFold(boxId)}
          >
            <ChevronDown className="chg-ico" aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="chg-fold"
            aria-pressed={folded}
            aria-label={folded ? `Marked read: ${file.name}` : `Mark ${file.name} as read`}
            title={folded ? "Read" : "Mark as read"}
            onClick={() => onToggleFold(boxId)}
          >
            {folded ? <Check className="chg-ico" aria-hidden="true" /> : null}
          </button>
        )}
        <b title={file.path}>{file.name}</b>
        {file.directory ? (
          <span className="chg-fb-dir" title={file.path}>
            <bdi>{file.directory}</bdi>
          </span>
        ) : null}
        {unanchored.length > 0 || rightMeta || showToggleCounts ? (
          <span className="chg-fb-end">
            {unanchored.length > 0 && onSelectThread ? (
              <button
                type="button"
                className="chg-fb-notes"
                title={unanchored[0]!.note ?? "Comment whose text is gone"}
                onClick={() => onSelectThread(unanchored[0]!)}
              >
                <MessageSquare className="chg-ico" aria-hidden="true" />
                <span>
                  {unanchored.length === 1
                    ? "1 comment, its text is gone"
                    : `${unanchored.length} comments, their text is gone`}
                </span>
              </button>
            ) : null}
            {rightMeta ? <small>{rightMeta}</small> : null}
            {showToggleCounts ? (
              <span className="chg-fb-cnt">
                {(additions ?? 0) > 0 ? <b className="chg-add">+{additions}</b> : null}
                {(additions ?? 0) > 0 && (deletions ?? 0) > 0 ? " " : null}
                {(deletions ?? 0) > 0 ? <b className="chg-del">−{deletions}</b> : null}
              </span>
            ) : null}
          </span>
        ) : null}
      </header>
      {folded ? null : (
        <FileDiffContent
          file={file}
          side={side}
          layout={layout}
          filterLines={filterLines}
          comments={comments}
          selectedRange={selectedRange}
          canComment={canComment}
          onStartLineComment={onStartLineComment}
          onSelectThread={onSelectThread}
          renderAfterLine={renderAfterLine}
        />
      )}
    </section>
  );
}

export function ChangeCodePane({
  detail,
  filesByPath,
  loading,
  error,
  sort,
  onSortChange,
  foldedBoxes,
  onToggleFold,
  loadingPath,
  onLoadFile,
  jumpTarget,
  onJumpDone,
  commentsByPath,
  selectedRange,
  canComment = false,
  onStartLineComment,
  onSelectThread,
}: {
  detail: ChangeDetail;
  filesByPath: ReadonlyMap<string, FileDiff>;
  loading: boolean;
  error: string | null;
  sort: CodeSort;
  onSortChange: (next: CodeSort) => void;
  foldedBoxes: ReadonlySet<string>;
  onToggleFold: (boxId: string) => void;
  loadingPath: string | null;
  onLoadFile: (path: string) => void;
  jumpTarget: { kind: "step"; index: number } | { kind: "file"; path: string } | null;
  onJumpDone: () => void;
  commentsByPath?: ReadonlyMap<string, PlacedChangeFileComments>;
  selectedRange?: SelectedCodeRange | null;
  canComment?: boolean;
  onStartLineComment?: (file: FileDiff, startLine: number, endLine: number) => void;
  onSelectThread?: (item: PlacedCodeThread) => void;
}) {
  const paneRef = useRef<HTMLElement>(null);
  const hasSteps = detail.steps.length > 0;
  const effectiveSort: CodeSort = hasSteps ? sort : "file";

  // Scroll to requested step or file when jumping from Explained.
  useEffect(() => {
    if (!jumpTarget || !paneRef.current) return;
    const selector =
      jumpTarget.kind === "step"
        ? `[data-step-index="${jumpTarget.index}"]`
        : `[data-file-path="${
            typeof CSS !== "undefined" && typeof CSS.escape === "function"
              ? CSS.escape(jumpTarget.path)
              : jumpTarget.path.replace(/"/g, '\\"')
          }"]`;
    const targetEl = paneRef.current.querySelector<HTMLElement>(selector);
    if (targetEl) {
      targetEl.scrollIntoView({ block: "start" });
      onJumpDone();
    }
  }, [jumpTarget, filesByPath, effectiveSort, onJumpDone]);

  const orderedFiles = useMemo(() => {
    const list = [...detail.files];
    list.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    return list;
  }, [detail.files]);

  const filesNotInSteps = useMemo(() => {
    if (!hasSteps) return [];
    const covered = new Set(detail.steps.flatMap((step) => step.files));
    return detail.files.filter((entry) => !covered.has(entry.path));
  }, [detail.files, detail.steps, hasSteps]);

  const renderFileOrLoader = (path: string, boxId: string, anchor: boolean) => {
    const loaded = filesByPath.get(path);
    const fileComments = commentsByPath?.get(path) ?? null;
    if (loaded) {
      return (
        <div key={boxId} data-nav-anchor={anchor ? "" : undefined}>
          <FileDiffBox
            file={loaded}
            boxId={boxId}
            folded={foldedBoxes.has(boxId)}
            onToggleFold={onToggleFold}
            comments={fileComments}
            selectedRange={selectedRange}
            canComment={canComment}
            onStartLineComment={onStartLineComment}
            onSelectThread={onSelectThread}
          />
        </div>
      );
    }
    const meta = detail.files.find((f) => f.path === path);
    const isBusy = loadingPath === path;
    return (
      <section
        key={boxId}
        className="chg-fb chg-fb-unloaded"
        data-file-path={path}
        data-nav-anchor={anchor ? "" : undefined}
      >
        <header>
          <b title={path}>{meta?.name ?? path.split("/").at(-1)}</b>
          {meta?.directory ? <span className="chg-fb-dir">{meta.directory}</span> : null}
          {fileComments && fileComments.all.length > 0 && onSelectThread ? (
            <button
              type="button"
              className="chg-fb-notes"
              onClick={() => onSelectThread(fileComments.all[0]!)}
            >
              <MessageSquare className="chg-ico" aria-hidden="true" />
              <span>
                {fileComments.all.length === 1
                  ? "1 comment"
                  : `${fileComments.all.length} comments`}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            className="chg-btn chg-btn-sm"
            disabled={isBusy}
            onClick={() => onLoadFile(path)}
          >
            {isBusy ? "Loading…" : "Load diff"}
          </button>
        </header>
      </section>
    );
  };

  return (
    <section className="chg-pane chg-code-pane" ref={paneRef} aria-label="Code">
      <div className="chg-in chg-wide">
        <div className="chg-top">
          <MakerFaces makers={detail.makers} agents={detail.agents} max={5} />
          <span>{makerNames(detail.makers)}</span>
          {hasSteps ? (
            <div className="chg-seg" role="group" aria-label="Code order">
              <button
                type="button"
                aria-pressed={effectiveSort === "order"}
                onClick={() => onSortChange("order")}
              >
                In order
              </button>
              <button
                type="button"
                aria-pressed={effectiveSort === "file"}
                onClick={() => onSortChange("file")}
              >
                By file
              </button>
            </div>
          ) : (
            <span className="chg-sm chg-top-count">
              {detail.files.length} {detail.files.length === 1 ? "file" : "files"}
            </span>
          )}
        </div>

        {loading && filesByPath.size === 0 ? (
          <p className="chg-sm" role="status">
            Reading diff…
          </p>
        ) : error ? (
          <p className="chg-sm" role="alert">
            {error}
          </p>
        ) : effectiveSort === "order" ? (
          <>
            {detail.steps.map((step, idx) => (
              <section
                key={`step-${idx}`}
                className="chg-step"
                data-step-index={idx}
                data-nav-anchor=""
              >
                <div className="chg-sh">
                  <i>{idx + 1}</i>
                  <div>
                    <h3>{step.title}</h3>
                    {step.text ? <p>{step.text}</p> : null}
                  </div>
                </div>
                {step.files.map((path) => renderFileOrLoader(path, `${detail.changeKey}|step-${idx}|${path}`, false))}
              </section>
            ))}
            {filesNotInSteps.length > 0 ? (
              <section className="chg-step" data-nav-anchor="">
                <div className="chg-sh">
                  <i>+</i>
                  <div>
                    <h3>Other changed files</h3>
                  </div>
                </div>
                {filesNotInSteps.map((file) =>
                  renderFileOrLoader(file.path, `${detail.changeKey}|rest|${file.path}`, false),
                )}
              </section>
            ) : null}
          </>
        ) : (
          orderedFiles.map((file) =>
            renderFileOrLoader(file.path, `${detail.changeKey}|file|${file.path}`, true),
          )
        )}
        {detail.filesTruncated ? (
          <p className="chg-sm chg-files-cut">Not all changed files are shown.</p>
        ) : null}
      </div>
    </section>
  );
}

function filterHalfHunks(hunks: readonly DiffHunk[], side: "before" | "now"): readonly DiffHunk[] {
  const dropKind = side === "before" ? "add" : "del";
  const dropMoved = side === "before" ? "moved_to" : "moved_from";
  const keepKind = side === "before" ? "del" : "add";
  const filtered: DiffHunk[] = [];
  for (const hunk of hunks) {
    const lines = hunk.lines.filter((line) => line.kind !== dropKind && line.kind !== dropMoved);
    if (lines.some((line) => line.kind === keepKind)) {
      filtered.push({ ...hunk, lines });
    }
  }
  return filtered;
}

export function BeforeAfterPane({
  detail,
  filesByPath,
  loading,
  error,
  side,
  foldedBoxes,
  onToggleFold,
  loadingPath,
  onLoadFile,
  commentsByPath,
  selectedRange,
  canComment = false,
  onStartLineComment,
  onSelectThread,
}: {
  detail: ChangeDetail;
  filesByPath: ReadonlyMap<string, FileDiff>;
  loading: boolean;
  error: string | null;
  side: "before" | "now";
  foldedBoxes: ReadonlySet<string>;
  onToggleFold: (boxId: string) => void;
  loadingPath: string | null;
  onLoadFile: (path: string) => void;
  commentsByPath?: ReadonlyMap<string, PlacedChangeFileComments>;
  selectedRange?: SelectedCodeRange | null;
  canComment?: boolean;
  onStartLineComment?: (file: FileDiff, startLine: number, endLine: number) => void;
  onSelectThread?: (item: PlacedCodeThread) => void;
}) {
  const heading = side === "before" ? "Before" : "Now";
  const summary = side === "before" ? detail.before : detail.now;

  const entries = useMemo(() => {
    const out: Array<
      | { kind: "loaded"; file: FileDiff }
      | { kind: "unloaded"; path: string; name: string; directory: string }
    > = [];
    const seen = new Set<string>();
    for (const meta of detail.files) {
      if (meta.isTest || meta.binary) continue;
      seen.add(meta.path);
      const loaded = filesByPath.get(meta.path);
      if (loaded) {
        if (loaded.isTest || loaded.binary) continue;
        const hunks = filterHalfHunks(loaded.hunks, side);
        if (hunks.length > 0) {
          out.push({ kind: "loaded", file: { ...loaded, hunks } });
        }
      } else {
        out.push({ kind: "unloaded", path: meta.path, name: meta.name, directory: meta.directory });
      }
    }
    for (const loaded of filesByPath.values()) {
      if (seen.has(loaded.path) || loaded.isTest || loaded.binary) continue;
      const hunks = filterHalfHunks(loaded.hunks, side);
      if (hunks.length > 0) {
        out.push({ kind: "loaded", file: { ...loaded, hunks } });
      }
    }
    return out;
  }, [detail.files, filesByPath, side]);

  return (
    <section className="chg-pane chg-code-pane" aria-label={heading}>
      <div className="chg-in chg-wide">
        <h1>{heading}</h1>
        {summary ? <p className="chg-lead">{summary}</p> : null}
        {loading && filesByPath.size === 0 ? (
          <p className="chg-sm" role="status">
            Reading diff…
          </p>
        ) : error && filesByPath.size === 0 ? (
          <p className="chg-sm" role="alert">
            {error}
          </p>
        ) : entries.length === 0 ? (
          <p className="chg-sm">
            {side === "before"
              ? "No non-test lines were removed in this change."
              : "No non-test lines were added in this change."}
          </p>
        ) : (
          entries.map((entry) =>
            entry.kind === "loaded" ? (
              <FileDiffBox
                key={`${side}-${entry.file.path}`}
                file={entry.file}
                boxId={`${detail.changeKey}|${side}|${entry.file.path}`}
                folded={foldedBoxes.has(`${detail.changeKey}|${side}|${entry.file.path}`)}
                onToggleFold={onToggleFold}
                side={side}
                comments={commentsByPath?.get(entry.file.path) ?? null}
                selectedRange={selectedRange}
                canComment={canComment}
                onStartLineComment={onStartLineComment}
                onSelectThread={onSelectThread}
              />
            ) : (
              <section
                key={`${side}-unloaded-${entry.path}`}
                className="chg-fb chg-fb-unloaded"
                data-file-path={entry.path}
              >
                <header>
                  <b title={entry.path}>{entry.name}</b>
                  {entry.directory ? <span className="chg-fb-dir">{entry.directory}</span> : null}
                  <button
                    type="button"
                    className="chg-btn chg-btn-sm"
                    disabled={loadingPath === entry.path}
                    onClick={() => onLoadFile(entry.path)}
                  >
                    {loadingPath === entry.path ? "Loading…" : "Load diff"}
                  </button>
                </header>
              </section>
            ),
          )
        )}
        {detail.filesTruncated ? (
          <p className="chg-sm chg-files-cut">Not all changed files are shown.</p>
        ) : null}
      </div>
    </section>
  );
}
