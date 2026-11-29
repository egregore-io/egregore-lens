import type { ComponentType } from "react";

// Public-clean editor types (v6 §5.1). Zero CodeMirror types may appear in this file.

export type EditorDocumentId = string & { readonly __editorDocumentId: unique symbol };

/** CodeMirror document units: UTF-16 code units of line text plus ONE unit per line break,
 *  whatever the separator. Never an offset into serialized multi-line text. */
export type EditorRange = Readonly<{ from: number; to: number }>;

/** 1-based line and 1-based UTF-16 column of the main selection head. */
export type EditorCursor = Readonly<{ line: number; column: number }>;

/** C39 file_range: lines 1-based, columns 0-based UTF-16, start inclusive, end exclusive. */
export type C39FileRange = Readonly<{
  startLine: number;
  endLine: number;
  startColumn?: number;
  endColumn?: number;
}>;

export type FacilityStatus = Readonly<{ available: boolean; reason?: string }>;

export type EditorLanguage =
  | "javascript"
  | "typescript"
  | "markdown"
  | "python"
  | "json"
  | "yaml"
  | "toml"
  | "css"
  | "scss"
  | "html"
  | "rust"
  | "go"
  | "shell"
  | "sql"
  | "plain";

export type LineBreakKind = "none" | "lf" | "crlf" | "cr" | "mixed";
export type LineEnding = LineBreakKind;

export type DocumentPhase = "open" | "delivering" | "disposing" | "disposed";
export type EditorDocumentPhase = DocumentPhase;

export type EditorChangeNotice = Readonly<{
  documentId: EditorDocumentId;
  version: number;
  text: string;
  reason: "idle" | "flush" | "blur" | "unmount" | "pagehide" | "dispose";
}>;

export type EditorSaveRequest = Readonly<{
  documentId: EditorDocumentId;
  version: number;
  text: string;
}>;

export type EditorDocumentInput = Readonly<{
  label: string;
  text: string;
  language?: EditorLanguage;
  lineBreaks?: "detect" | "lf" | "crlf" | "cr";
  readOnly?: boolean;
  idleMs?: number;
  onChange?(notice: EditorChangeNotice): void;
  onSaveRequest?(request: EditorSaveRequest): void;
}>;

export type EditorDocumentState = Readonly<{
  version: number;
  savedVersion: number | null;
  dirty: boolean;
  disposed: boolean;
  readOnly: boolean;
  readOnlyReason?: string;
  lineBreaks: LineBreakKind;
  mixedLineEndings: boolean;
}>;
export type EditorDocumentSnapshot = EditorDocumentState;

export type FlushResult = Readonly<{
  status: "delivered" | "clean" | "disposed" | "failed" | "busy";
  version: number;
}>;

export type DisposeResult = Readonly<{
  status: "disposed";
  dirty: boolean;
}>;

export type EditorDocumentEvent = Readonly<{
  type: "selection" | "version" | "dirty";
}>;

export type AcknowledgeSavedResult = "ok" | "older" | "unknown-version" | "disposed";

export type EditorDocumentSelection = Readonly<{
  version: number;
  main: EditorRange;
  ranges: readonly EditorRange[];
}>;

export type TrackRangeResult =
  | Readonly<{ status: "ok"; range: TrackedRange }>
  | Readonly<{ status: "limit" | "invalid" | "disposed" }>;

export type SetMarksResult =
  | Readonly<{ status: "applied"; applied: number; dropped: number }>
  | Readonly<{ status: "stale" | "disposed" }>
  | Readonly<{ status: "refused"; reason: "invalid-layer" | "layer-limit" }>;

export type RunCommandResult = "ran" | "not-applicable" | "unknown" | "disposed";

export type C39AnchorResult =
  | Readonly<{ status: "ok"; anchor: FrozenAnchor }>
  | Readonly<{ status: "refused"; reason: "empty-quote" | "too-long" }>;

export interface EditorDocumentHandle {
  readonly id: EditorDocumentId;
  state(): EditorDocumentState;
  flush(): FlushResult;
  acknowledgeSaved(ack: Readonly<{ version: number; revision: string }>): AcknowledgeSavedResult;
  text(): string;
  slice(range: EditorRange): string;
  toFileRange(range: EditorRange): C39FileRange;
  fromFileRange(fileRange: C39FileRange): EditorRange | null;
  trackRange(range: EditorRange): TrackRangeResult;
  replaceRange(request: ReplaceRangeRequest): ReplaceRangeResult;
  setMarks(
    layer: string,
    marks: readonly EditorMark[],
    options?: Readonly<{ version?: number }>,
  ): SetMarksResult;
  runCommand(id: string): RunCommandResult;
  selection(): EditorDocumentSelection | null;
  reveal(range: EditorRange, options?: Readonly<{ select?: boolean }>): boolean;
  focus(): boolean;
  subscribe(listener: (event: EditorDocumentEvent) => void): () => void;
  dispose(options?: Readonly<{ unsaved?: "warn" | "consumer-owns" }>): DisposeResult;
}

declare const trackedRangeBrand: unique symbol;

export interface TrackedRange {
  readonly [trackedRangeBrand]: true;
  current():
    | Readonly<{ status: "live"; version: number; range: EditorRange; text: string }>
    | Readonly<{ status: "deleted" | "released" | "disposed" }>;
  freeze():
    | FrozenAnchor
    | Readonly<{ status: "unsaved"; version: number; savedVersion: number | null }>
    | Readonly<{ status: "deleted" | "too-long" | "released" | "disposed" }>;
  release(): void;
}

export type FrozenAnchor = Readonly<{
  documentId: EditorDocumentId;
  version: number;
  revision: string;
  range: EditorRange;
  fileRange: C39FileRange;
  quote: string;
  before: string;
  after: string;
}>;

export type ReplaceRangeRequest = Readonly<{
  target: EditorRange | TrackedRange;
  expectText: string;
  expectVersion?: number;
  insert: string;
  selection?: "map" | "inserted" | "after";
}>;

export type ReplaceRangeResult =
  | Readonly<{ status: "applied"; version: number; range: EditorRange }>
  | Readonly<{ status: "stale"; reason: "text-mismatch" | "version-mismatch" | "range-deleted" }>
  | Readonly<{ status: "refused"; reason: "read-only" | "disposed" | "invalid" | "too-large" }>;

export const MARK_TONES = ["neutral", "accent", "positive", "warning", "danger", "info"] as const;
export type MarkTone = (typeof MARK_TONES)[number];

export type EditorMark = Readonly<{
  id: string;
  range: EditorRange;
  kind: "highlight" | "underline" | "strike" | "insert";
  tone: MarkTone;
  className?: string;
  text?: string;
  hint?: string;
  actions?: readonly Readonly<{ id: string; label: string }>[];
}>;

export type EditorMenuItem = Readonly<{
  id: string;
  label: string;
  when?: "always" | "selection" | "editable" | "selection-editable";
}>;

export type ContextContributionRequest = Readonly<{
  documentId: EditorDocumentId;
  version: number;
  selectionGeneration: number;
  pointer: number;
  line: Readonly<{ number: number; from: number; to: number }>;
  window: Readonly<{ from: number; to: number; text: string }>;
  wordHint: EditorRange | null;
  selection: EditorRange;
}>;

export type ContextContributedItem = Readonly<{
  id: string;
  label: string;
  target: EditorRange;
  expectText: string;
}>;

export type ContributeContextItems = (
  request: ContextContributionRequest,
) => readonly ContextContributedItem[] | Promise<readonly ContextContributedItem[]>;

export type EditorTextCommand =
  | Readonly<{ id: string; kind: "wrap"; open: string; close?: string }>
  | Readonly<{ id: string; kind: "linePrefix"; prefix: string }>
  | Readonly<{ id: string; kind: "stripInline"; markers: readonly string[] }>;

export type EditorCommandId =
  | "edit.undo"
  | "edit.redo"
  | "edit.selectAll"
  | "edit.indent"
  | "edit.dedent"
  | "search.open"
  | "search.next"
  | "search.previous"
  | "search.replace"
  | "md.bold"
  | "md.italic"
  | "md.strike"
  | "md.code"
  | `md.heading.${1 | 2 | 3 | 4 | 5 | 6}`
  | "md.quote"
  | "md.bulletList"
  | "md.orderedList";

export type EditorPresentation = Readonly<{
  ariaLabel: string;
  mode: "code" | "prose";
  markdownView?: "source" | "live";
  keymap?: "standard" | "vim";
  search?: boolean;
  menu?: boolean;
  lineNumbers?: boolean;
  folding?: boolean;
  activeLine?: boolean;
  wrap?: boolean;
  font?: Readonly<{ family?: string; sizePx?: number; lineHeight?: number }>;
  measureCh?: number;
  theme?: Readonly<
    Partial<
      Record<
        | "background"
        | "text"
        | "caret"
        | "selection"
        | "activeLine"
        | "gutterText"
        | "heading"
        | "emphasis"
        | "link"
        | "code"
        | "quote"
        | "markAccent",
        string
      >
    >
  >;
}>;

export type EditorMenuAction = Readonly<{
  documentId: EditorDocumentId;
  version: number;
  selectionGeneration: number;
  itemId: string;
  selection: EditorRange | null;
  pointer: number | null;
  contributed?: Readonly<{ target: EditorRange; expectText: string }>;
}>;

export type EditorKeyAction = Readonly<{
  documentId: EditorDocumentId;
  version: number;
  command: string;
}>;

export type EditorMarkAction = Readonly<{
  documentId: EditorDocumentId;
  version: number;
  layer: string;
  markId: string;
  actionId: string;
  range: EditorRange;
}>;

export type EditorMenuContext = Readonly<{
  documentId: EditorDocumentId;
  version: number;
  viewGeneration: number;
  selectionGeneration: number;
  ranges: readonly EditorRange[];
  selection: EditorRange | null;
  pointer: number | null;
}>;

export type EditorHostMenuItem = Readonly<{
  id: string;
  label: string;
  when: "selection" | "always";
  disabledReason?: string;
  run(context: EditorMenuContext): void;
}>;

export type EditorViewProps = Readonly<{
  document: EditorDocumentHandle;
  presentation: EditorPresentation;
  menu?: readonly EditorMenuItem[];
  contributeContextItems?: ContributeContextItems;
  keys?: readonly Readonly<{ key: string; command: string }>[];
  textCommands?: readonly EditorTextCommand[];
  onMenuAction?(action: EditorMenuAction): void;
  onKeyCommand?(action: EditorKeyAction): void;
  onMarkAction?(action: EditorMarkAction): void;
  autoFocus?: boolean;
}>;

export type LensEditorComponent = ComponentType<EditorViewProps>;

export const EDITOR_LIMITS = Object.freeze({
  textUnits: 8_388_608,
  replaceInsertUnits: 1_048_576,
  idleMsMin: 100,
  idleMsMax: 5_000,
  idleMsDefault: 500,
  labelCodePoints: 120,
  revisionChars: 128,
  trackedRangesPerDocument: 512,
  quoteUnits: 4_000,
  contextUnits: 500,
  markLayers: 8,
  marksPerLayer: 5_000,
  markActions: 3,
  markActionLabel: 24,
  markText: 2_000,
  markHint: 200,
  menuItems: 12,
  keys: 32,
  textCommands: 32,
  textCommandUnits: 16,
  stripInlineMarkers: 8,
  fontFamilyChars: 200,
  fontSizePx: [10, 32] as const,
  lineHeight: [1, 2.5] as const,
  measureCh: [40, 120] as const,
  markLayerName: /^[A-Za-z0-9._:-]{1,64}$/,
  documentsPerOwner: 64,
  menuItemLabel: 40,
  contributedItems: 8,
  contributedCandidatesInspected: 32,
  contributedLabel: 80,
  contributedTargetUnits: 2_000,
  contributionWindowUnits: 2_000,
  contributionDeadlineMs: 150,
});
