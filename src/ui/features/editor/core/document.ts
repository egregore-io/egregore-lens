import {
  EditorState,
  StateField,
  Transaction,
  type StateEffect,
  type Text,
  type TransactionSpec,
} from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { history, isolateHistory } from "@codemirror/commands";
import { surfaceUserActionError } from "@/stores/userActions";
import { executeEditorCommand } from "./commands";
import { compartments } from "./compartments";
import {
  createCallbackFence,
  createFence,
  type CallbackFence,
  type ReportCallbackError,
} from "./fence";
import { cachedLanguageSupport, loadLanguageSupport } from "./language";
import {
  marksStateField,
  setMarksLayerEffect,
  validateAndBuildMarksLayer,
} from "./marks";
import { registerPagehideFlush } from "./pagehide";
import {
  createTrackedRangeManager,
  fromFileRange as docFromFileRange,
  toFileRange as docToFileRange,
} from "./ranges";
import {
  MIXED_LINE_ENDINGS_REASON,
  createMixedSource,
  detectLineBreaks,
  externalChange,
  lineSeparatorExtension,
  serializeDocument,
  serializeRange,
  type MixedSource,
} from "./serialize";
import {
  EDITOR_LIMITS,
  type AcknowledgeSavedResult,
  type C39FileRange,
  type DisposeResult,
  type DocumentPhase,
  type EditorChangeNotice,
  type EditorDocumentEvent,
  type EditorDocumentHandle,
  type EditorDocumentId,
  type EditorDocumentInput,
  type EditorDocumentSelection,
  type EditorDocumentState,
  type EditorMark,
  type EditorRange,
  type EditorTextCommand,
  type FlushResult,
  type LineBreakKind,
  type ReplaceRangeRequest,
  type ReplaceRangeResult,
  type RunCommandResult,
  type SetMarksResult,
  type TrackRangeResult,
} from "./types";

export { externalChange };

export const versionField = StateField.define<number>({
  create: () => 0,
  update: (value, tr) => (tr.docChanged ? value + 1 : value),
});

export const selectionGenerationField = StateField.define<number>({
  create: () => 0,
  update: (value, tr) => (tr.docChanged || tr.selection !== undefined ? value + 1 : value),
});

export function selectionGeneration(state: EditorState): number {
  return state.field(selectionGenerationField);
}

export type DocumentDeps = Readonly<{
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  requestAnimationFrame(fn: () => void): void;
  warnUnsaved(label: string): void;
  reportCallbackError: ReportCallbackError;
}>;

export type ExternalChangeResult =
  | Readonly<{ status: "applied"; version: number }>
  | Readonly<{ status: "noop" }>
  | Readonly<{ status: "disposed" }>
  | Readonly<{ status: "replace-required"; reason: "mixed-line-endings" | "line-ending-change" }>;

export type RequestSaveResult = "requested" | "busy" | "failed" | "disposed" | "unhandled";

export type DocumentInternals = Readonly<{
  currentState(): EditorState;
  attach(
    view: EditorView,
  ): Readonly<{ attached: true; scroll: StateEffect<unknown> | null }> | Readonly<{ attached: false }>;
  attachState(): "free" | "attached" | "disposed";
  isViewCurrent(viewGeneration: number): boolean;
  setTextCommands(viewGeneration: number, commands: readonly EditorTextCommand[]): void;
  getTextCommands(): readonly EditorTextCommand[];
  setSearchEnabled(viewGeneration: number, enabled: boolean): void;
  detach(view: EditorView): void;
  onViewUpdate(update: ViewUpdate): void;
  dispatch(spec: TransactionSpec): void;
  applyExternalChange(nextText: string): ExternalChangeResult;
  addTransactionListener(
    listener: (batch: Readonly<{ transactions: readonly Transaction[]; state: EditorState }>) => void,
  ): () => void;
  setReadOnly(readOnly: boolean): void;
  onDisposed(listener: () => void): () => void;
  outwardText(): string;
  deliver(reason: EditorChangeNotice["reason"]): FlushResult;
  requestSave(): RequestSaveResult;
  fence: CallbackFence;
  canAttach(): boolean;
  readonly lineBreakKind: LineBreakKind;
  readonly mixedLineEndings: boolean;
  viewGeneration(): number;
  scrollSnapshot(): StateEffect<unknown> | null;
}>;

type FinalDocument =
  | Readonly<{ kind: "mixed"; source: MixedSource; doc: Text }>
  | Readonly<{ kind: "pure"; state: EditorState }>;

const internalsMap = new WeakMap<EditorDocumentHandle, DocumentInternals>();
const liveDocumentSet = new Set<EditorDocumentHandle>();
let totalCreatedDocuments = 0;
let documentSerial = 0;

export function createdDocumentCount(): number {
  return totalCreatedDocuments;
}

export function liveDocumentCount(): number {
  return liveDocumentSet.size;
}

export function liveDocuments(): readonly EditorDocumentHandle[] {
  return [...liveDocumentSet];
}

export function documentInternals(handle: EditorDocumentHandle): DocumentInternals {
  const internals = internalsMap.get(handle);
  if (!internals) {
    throw new TypeError("Expected an EditorDocumentHandle created by createEditorDocument.");
  }
  return internals;
}

const defaultDeps: DocumentDeps = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  requestAnimationFrame: (fn) => {
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(fn);
    } else {
      globalThis.setTimeout(fn, 16);
    }
  },
  warnUnsaved: (label) => {
    surfaceUserActionError(new Error("unsaved editor changes"), {
      area: "editor",
      action: "editor.dispose",
      message: `"${label}" closed with unsaved changes.`,
    });
  },
  reportCallbackError: (label, kind, error) => {
    console.error(`[editor:${label}] ${kind} callback failed:`, error);
  },
};

function mintDocumentId(): EditorDocumentId {
  documentSerial += 1;
  const serial = documentSerial.toString(36);
  const rand = Math.floor(Math.random() * 36 ** 8)
    .toString(36)
    .padStart(8, "0");
  return `edoc-${serial}-${rand}` as EditorDocumentId;
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _cp of value) count += 1;
  return count;
}

function validateInput(input: EditorDocumentInput): void {
  if (!input || typeof input !== "object") {
    throw new TypeError("EditorDocumentInput must be an object.");
  }
  if (typeof input.label !== "string") {
    throw new TypeError("EditorDocumentInput.label must be a string.");
  }
  const labelLen = codePointLength(input.label);
  if (labelLen < 1 || labelLen > EDITOR_LIMITS.labelCodePoints) {
    throw new TypeError(
      `EditorDocumentInput.label must be 1..${EDITOR_LIMITS.labelCodePoints} code points.`,
    );
  }
  if (typeof input.text !== "string") {
    throw new TypeError("EditorDocumentInput.text must be a string.");
  }
  if (input.text.length > EDITOR_LIMITS.textUnits) {
    throw new RangeError(
      `EditorDocumentInput.text exceeds maximum length (${EDITOR_LIMITS.textUnits} UTF-16 units).`,
    );
  }
  if (input.onChange !== undefined && typeof input.onChange !== "function") {
    throw new TypeError("EditorDocumentInput.onChange must be a function.");
  }
  if (input.onSaveRequest !== undefined && typeof input.onSaveRequest !== "function") {
    throw new TypeError("EditorDocumentInput.onSaveRequest must be a function.");
  }
}

function validateRange(docLength: number, range: EditorRange): void {
  if (
    !range ||
    typeof range !== "object" ||
    !Number.isInteger(range.from) ||
    !Number.isInteger(range.to) ||
    range.from < 0 ||
    range.to < range.from ||
    range.to > docLength
  ) {
    throw new RangeError(
      `Invalid editor range { from: ${range?.from}, to: ${range?.to} } for document length ${docLength}.`,
    );
  }
}

function resolveIdleMs(
  value: number | undefined,
  reportOnce: (key: string, message: string) => void,
): number {
  if (value === undefined) return EDITOR_LIMITS.idleMsDefault;
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= EDITOR_LIMITS.idleMsMin &&
    value <= EDITOR_LIMITS.idleMsMax
  ) {
    return value;
  }
  reportOnce(
    "idleMs",
    `Invalid idleMs (${String(value)}); using default ${EDITOR_LIMITS.idleMsDefault}ms.`,
  );
  return EDITOR_LIMITS.idleMsDefault;
}

function resolveLineBreaks(
  text: string,
  declared: EditorDocumentInput["lineBreaks"],
  reportOnce: (key: string, message: string) => void,
): LineBreakKind {
  const detected = detectLineBreaks(text);
  if (declared === undefined || declared === "detect") return detected;
  if (declared !== "lf" && declared !== "crlf" && declared !== "cr") {
    reportOnce("lineBreaks", `Ignoring invalid lineBreaks value (${String(declared)}).`);
    return detected;
  }
  if (detected === "none") return declared;
  if (detected !== declared) {
    reportOnce(
      "lineBreaks-mismatch",
      `Declared lineBreaks "${declared}" disagrees with detected "${detected}"; keeping detected.`,
    );
  }
  return detected;
}

function computeMinimalExternalChange(
  prevText: string,
  nextText: string,
  separator: string,
): { from: number; to: number; insert: string } {
  const prevLen = prevText.length;
  const nextLen = nextText.length;
  const minLen = Math.min(prevLen, nextLen);

  let prefix = 0;
  while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    prevText.charCodeAt(prevLen - 1 - suffix) === nextText.charCodeAt(nextLen - 1 - suffix)
  ) {
    suffix += 1;
  }

  // Never split a CRLF pair at the diff boundary.
  if (separator === "\r\n") {
    if (prefix > 0 && prevText.charCodeAt(prefix - 1) === 13 && prevText.charCodeAt(prefix) === 10) {
      prefix -= 1;
    }
    const prevEnd = prevLen - suffix;
    if (
      suffix > 0 &&
      prevEnd > prefix &&
      prevEnd < prevLen &&
      prevText.charCodeAt(prevEnd - 1) === 13 &&
      prevText.charCodeAt(prevEnd) === 10
    ) {
      suffix -= 1;
    }
    const nextEnd = nextLen - suffix;
    if (
      suffix > 0 &&
      nextEnd > prefix &&
      nextEnd < nextLen &&
      nextText.charCodeAt(nextEnd - 1) === 13 &&
      nextText.charCodeAt(nextEnd) === 10
    ) {
      suffix -= 1;
    }
  }

  const prevEnd = prevLen - suffix;
  const nextEnd = nextLen - suffix;
  const insert = nextText.slice(prefix, nextEnd);

  if (separator !== "\r\n") {
    return { from: prefix, to: prevEnd, insert };
  }

  // Convert serialized offsets (where \r\n is 2 units) into CodeMirror document units (1 unit per break).
  let crlfBeforePrefix = 0;
  for (let i = 0; i < prefix; i += 1) {
    if (prevText.charCodeAt(i) === 13 && prevText.charCodeAt(i + 1) === 10) {
      crlfBeforePrefix += 1;
      i += 1;
    }
  }
  let crlfInSpan = 0;
  for (let i = prefix; i < prevEnd; i += 1) {
    if (prevText.charCodeAt(i) === 13 && prevText.charCodeAt(i + 1) === 10) {
      crlfInSpan += 1;
      i += 1;
    }
  }

  return {
    from: prefix - crlfBeforePrefix,
    to: prevEnd - crlfBeforePrefix - crlfInSpan,
    insert,
  };
}

export function createEditorDocument(
  input: EditorDocumentInput,
  overrides: Partial<DocumentDeps> = {},
): EditorDocumentHandle {
  const deps: DocumentDeps = { ...defaultDeps, ...overrides };
  validateInput(input);

  const label = input.label;
  const reportedProblems = new Set<string>();
  const reportOnce = (key: string, message: string): void => {
    if (reportedProblems.has(key)) return;
    reportedProblems.add(key);
    console.warn(`[editor:${label}] ${message}`);
  };

  const idleMs = resolveIdleMs(input.idleMs, reportOnce);
  const kind = resolveLineBreaks(input.text, input.lineBreaks, reportOnce);
  const mixedLineEndings = kind === "mixed";
  const mixedSource = mixedLineEndings ? createMixedSource(input.text) : null;
  const readOnlyReason = mixedLineEndings ? MIXED_LINE_ENDINGS_REASON : undefined;
  let readOnly = Boolean(input.readOnly) || mixedLineEndings;

  const id = mintDocumentId();
  totalCreatedDocuments += 1;

  let phase: DocumentPhase = "open";
  let finalized = false;

  const language = input.language ?? "plain";
  const initialLanguage = cachedLanguageSupport(language);

  let state = EditorState.create({
    doc: input.text,
    extensions: [
      versionField,
      history(),
      marksStateField,
      lineSeparatorExtension(kind, (reason) => reportOnce(`sep:${reason}`, reason)),
      selectionGenerationField,
      EditorState.transactionFilter.of((tr) =>
        tr.docChanged && (phase === "disposing" || phase === "disposed") ? [] : tr,
      ),
      compartments.readOnly.of(EditorState.readOnly.of(readOnly)),
      compartments.language.of(initialLanguage ?? []),
      compartments.view.of([]),
    ],
  });
  let view: EditorView | null = null;
  const viewFence = createFence();
  let scrollAnchor: StateEffect<unknown> | null = null;
  let activeTextCommands: readonly EditorTextCommand[] = [];
  let searchEnabledFlag = true;

  let deliveredVersion = 0;
  let inFlightVersion = -1;
  let savedVersion: number | null = null;
  let savedRevision: string | null = null;
  let finalRecord: {
    state: EditorDocumentState;
    text: string;
    doc: FinalDocument;
    result: DisposeResult;
  } | null = null;

  let idleHandle: unknown = null;
  let unregisterPagehide: (() => void) | null = null;
  let lastDirty = false;

  const txListeners = new Set<
    (batch: Readonly<{ transactions: readonly Transaction[]; state: EditorState }>) => void
  >();
  const subscribers = new Set<(event: EditorDocumentEvent) => void>();
  const disposeListeners = new Set<() => void>();
  const pendingEvents = new Set<EditorDocumentEvent["type"]>();
  let frameScheduled = false;

  const fence = createCallbackFence(label, deps.reportCallbackError);

  const current = (): EditorState => (view ? view.state : state);
  const version = (): number => current().field(versionField);
  const isDirty = (): boolean => (savedVersion === null ? version() > 0 : version() !== savedVersion);
  const outwardText = (): string => (mixedSource ? mixedSource.text() : serializeDocument(current()));
  const alive = (): boolean => !finalized && phase !== "disposing" && phase !== "disposed";
  const pending = (): boolean => version() > Math.max(deliveredVersion, inFlightVersion);

  function safe(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      try {
        deps.reportCallbackError(label, "listener", error);
      } catch {
        // Swallowed per L7a/L11.
      }
    }
  }

  function clearIdle(): void {
    if (idleHandle !== null) {
      deps.clearTimeout(idleHandle);
      idleHandle = null;
    }
  }

  function armIdle(): void {
    if (!alive() || !input.onChange || !pending()) return;
    clearIdle();
    idleHandle = deps.setTimeout(() => {
      idleHandle = null;
      deliver("idle");
    }, idleMs);
  }

  function syncPagehide(): void {
    const want = alive() && Boolean(input.onChange) && pending();
    if (want && !unregisterPagehide) {
      unregisterPagehide = registerPagehideFlush(() => {
        deliver("pagehide");
      });
    }
    if (!want && unregisterPagehide) {
      unregisterPagehide();
      unregisterPagehide = null;
    }
  }

  function emit(type: EditorDocumentEvent["type"]): void {
    if (!alive() || subscribers.size === 0) return;
    pendingEvents.add(type);
    if (frameScheduled) return;
    frameScheduled = true;
    deps.requestAnimationFrame(() => {
      frameScheduled = false;
      if (!alive()) {
        pendingEvents.clear();
        return;
      }
      const types = [...pendingEvents];
      pendingEvents.clear();
      for (const eventType of types) {
        const event = Object.freeze({ type: eventType });
        for (const listener of [...subscribers]) {
          safe(() => listener(event));
        }
      }
    });
  }

  function deliverOnce(reason: EditorChangeNotice["reason"]): FlushResult {
    const v = version();
    if (!input.onChange) {
      deliveredVersion = v;
      syncPagehide();
      return { status: "delivered", version: v };
    }
    const notice: EditorChangeNotice = Object.freeze({
      documentId: id,
      version: v,
      text: outwardText(),
      reason,
    });
    const entered = phase;
    if (phase === "open") phase = "delivering";
    inFlightVersion = v;
    const { outcome } = fence("onChange", () => true, input.onChange, notice);
    inFlightVersion = -1;
    if (phase === "delivering") phase = entered;
    if (finalized) {
      return { status: outcome === "called" ? "delivered" : "failed", version: v };
    }
    if (outcome === "called") {
      deliveredVersion = Math.max(deliveredVersion, v);
    }
    syncPagehide();
    return { status: outcome === "called" ? "delivered" : "failed", version: v };
  }

  function deliver(reason: EditorChangeNotice["reason"]): FlushResult {
    if (phase === "disposed") {
      return { status: "disposed", version: finalRecord!.state.version };
    }
    if (phase === "delivering") {
      return { status: "busy", version: version() };
    }
    if (phase === "disposing" && reason !== "dispose") {
      return { status: "disposed", version: version() };
    }
    clearIdle();
    if (!pending()) {
      return { status: "clean", version: version() };
    }
    let result = deliverOnce(reason);
    if (result.status === "delivered" && reason !== "idle" && alive() && pending()) {
      result = deliverOnce(reason);
    }
    armIdle();
    syncPagehide();
    return result;
  }

  function onTransactions(transactions: readonly Transaction[], next: EditorState): void {
    if (!alive()) return;
    const changed = transactions.some((tr) => tr.docChanged);
    for (const tr of transactions) {
      if (tr.docChanged) {
        trackedRanges.mapChanges(tr.changes);
      }
    }
    for (const listener of [...txListeners]) {
      safe(() => listener({ transactions, state: next }));
    }
    if (changed) {
      armIdle();
      syncPagehide();
      emit("version");
    }
    if (changed || transactions.some((tr) => tr.selection !== undefined)) {
      emit("selection");
    }
    const dirty = isDirty();
    if (dirty !== lastDirty) {
      lastDirty = dirty;
      emit("dirty");
    }
  }

  function requestSave(): RequestSaveResult {
    if (!alive()) return "disposed";
    if (phase === "delivering") return "busy";
    if (!input.onSaveRequest) return "unhandled";
    const v = version();
    const text = outwardText();
    clearIdle();
    phase = "delivering";
    inFlightVersion = v;
    const { outcome } = fence("onSaveRequest", () => true, input.onSaveRequest, {
      documentId: id,
      version: v,
      text,
    });
    inFlightVersion = -1;
    if (phase === "delivering") phase = "open";
    if (finalized) {
      return outcome === "called" ? "requested" : "failed";
    }
    if (outcome === "called") {
      deliveredVersion = Math.max(deliveredVersion, v);
    }
    armIdle();
    syncPagehide();
    return outcome === "called" ? "requested" : "failed";
  }

  function dispatch(spec: TransactionSpec): void {
    if (!alive()) return;
    if (view) {
      view.dispatch(spec);
      return;
    }
    const tr = state.update(spec);
    state = tr.state;
    onTransactions([tr], state);
  }

  if (language !== "plain" && !initialLanguage) {
    void loadLanguageSupport(language)
      .then((extension) => {
        if (!alive() || !extension) return;
        dispatch({ effects: compartments.language.reconfigure(extension) });
      })
      .catch(() => {
        // Graceful degradation: leave plain text rendering if grammar load fails.
      });
  }

  function applyExternalChange(nextText: string): ExternalChangeResult {
    if (!alive()) return { status: "disposed" };
    const prevText = outwardText();
    if (nextText === prevText) return { status: "noop" };
    if (mixedLineEndings) {
      return { status: "replace-required", reason: "mixed-line-endings" };
    }
    const nextKind = detectLineBreaks(nextText);
    if (nextKind === "mixed") {
      return { status: "replace-required", reason: "mixed-line-endings" };
    }
    const currentSep = current().lineBreak;
    if (nextKind !== "none") {
      const nextSep = nextKind === "crlf" ? "\r\n" : nextKind === "cr" ? "\r" : "\n";
      if (nextSep !== currentSep) {
        return { status: "replace-required", reason: "line-ending-change" };
      }
    }
    const diff = computeMinimalExternalChange(prevText, nextText, currentSep);
    dispatch({
      changes: diff,
      annotations: [Transaction.addToHistory.of(false), externalChange.of(true)],
    });
    return { status: "applied", version: version() };
  }

  function dispose(options?: Readonly<{ unsaved?: "warn" | "consumer-owns" }>): DisposeResult {
    if (phase === "disposing" || phase === "disposed") {
      return finalized ? finalRecord!.result : { status: "disposed", dirty: isDirty() };
    }
    phase = "disposing";
    deliver("dispose");
    if (!finalized) {
      finalized = true;
      const dirty = isDirty();
      const snapshotState = current();
      const finalState: EditorDocumentState = Object.freeze({
        version: version(),
        savedVersion,
        dirty,
        disposed: true,
        readOnly,
        ...(readOnlyReason ? { readOnlyReason } : {}),
        lineBreaks: kind,
        mixedLineEndings,
      });
      finalRecord = {
        state: finalState,
        text: outwardText(),
        doc: mixedSource
          ? { kind: "mixed", source: mixedSource, doc: snapshotState.doc }
          : { kind: "pure", state: snapshotState },
        result: Object.freeze({ status: "disposed", dirty }),
      };
      clearIdle();
      if (unregisterPagehide) {
        unregisterPagehide();
        unregisterPagehide = null;
      }
      if (dirty && (options?.unsaved ?? "warn") === "warn") {
        safe(() => deps.warnUnsaved(label));
      }
      phase = "disposed";
      viewFence.dispose();
      activeTextCommands = [];
      trackedRanges.disposeAll();
      for (const listener of [...disposeListeners]) {
        safe(listener);
      }
      subscribers.clear();
      txListeners.clear();
      disposeListeners.clear();
      pendingEvents.clear();
      liveDocumentSet.delete(handle);
    }
    return finalRecord!.result;
  }

  function readSlice(range: EditorRange): string {
    if (finalized) {
      const finalDoc = finalRecord!.doc;
      if (finalDoc.kind === "mixed") {
        validateRange(finalDoc.doc.length, range);
        return finalDoc.source.slice(finalDoc.doc, range);
      }
      validateRange(finalDoc.state.doc.length, range);
      return serializeRange(finalDoc.state, range);
    }
    const st = current();
    validateRange(st.doc.length, range);
    if (mixedSource) {
      return mixedSource.slice(st.doc, range);
    }
    return serializeRange(st, range);
  }

  const trackedRanges = createTrackedRangeManager({
    documentId: id,
    isAlive: alive,
    isDisposingOrDisposed: () => finalized || phase === "disposing" || phase === "disposed",
    isReadOnly: () => readOnly || mixedLineEndings,
    currentState: current,
    version,
    savedInfo: () => ({ version: savedVersion, revision: savedRevision }),
    slice: readSlice,
    dispatchReplace: ({ from, to, insert, selection }) => {
      const beforeDoc = current().doc;
      const insertedEnd = from + insert.length - (insert.split("\r\n").length - 1);
      const spec: TransactionSpec = {
        changes: { from, to, insert },
        annotations: isolateHistory.of("full"),
        userEvent: "input.replace.plugin",
      };
      if (selection === "inserted") {
        spec.selection = { anchor: from, head: insertedEnd };
      } else if (selection === "after") {
        spec.selection = { anchor: insertedEnd, head: insertedEnd };
      }
      void beforeDoc;
      dispatch(spec);
      const nextSt = current();
      const mappedTo = Math.min(nextSt.doc.length, insertedEnd);
      return {
        version: version(),
        range: Object.freeze({ from, to: mappedTo }),
      };
    },
  });

  const handle: EditorDocumentHandle = {
    get id(): EditorDocumentId {
      return id;
    },

    state(): EditorDocumentState {
      if (finalized) return finalRecord!.state;
      return Object.freeze({
        version: version(),
        savedVersion,
        dirty: isDirty(),
        disposed: false,
        readOnly,
        ...(readOnlyReason ? { readOnlyReason } : {}),
        lineBreaks: kind,
        mixedLineEndings,
      });
    },

    flush(): FlushResult {
      return deliver("flush");
    },

    acknowledgeSaved(ack: Readonly<{ version: number; revision: string }>): AcknowledgeSavedResult {
      if (!ack || typeof ack !== "object") {
        throw new TypeError("acknowledgeSaved expects an object with version and revision.");
      }
      if (typeof ack.version !== "number" || !Number.isSafeInteger(ack.version) || ack.version < 0) {
        throw new TypeError("acknowledgeSaved.version must be a non-negative integer.");
      }
      if (
        typeof ack.revision !== "string" ||
        ack.revision.length < 1 ||
        ack.revision.length > EDITOR_LIMITS.revisionChars
      ) {
        throw new TypeError(
          `acknowledgeSaved.revision must be a string of 1..${EDITOR_LIMITS.revisionChars} characters.`,
        );
      }
      if (finalized) return "disposed";
      if (ack.version > version()) return "unknown-version";
      if (savedVersion !== null && ack.version < savedVersion) return "older";
      savedVersion = ack.version;
      savedRevision = ack.revision;
      const dirty = isDirty();
      if (dirty !== lastDirty) {
        lastDirty = dirty;
        emit("dirty");
      }
      return "ok";
    },

    text(): string {
      if (finalized) return finalRecord!.text;
      return outwardText();
    },

    slice: readSlice,

    toFileRange(range: EditorRange): C39FileRange {
      const docNow = finalized
        ? finalRecord!.doc.kind === "mixed"
          ? finalRecord!.doc.doc
          : finalRecord!.doc.state.doc
        : current().doc;
      return docToFileRange(docNow, range);
    },

    fromFileRange(fileRange: C39FileRange): EditorRange | null {
      const docNow = finalized
        ? finalRecord!.doc.kind === "mixed"
          ? finalRecord!.doc.doc
          : finalRecord!.doc.state.doc
        : current().doc;
      return docFromFileRange(docNow, fileRange);
    },

    trackRange(range: EditorRange): TrackRangeResult {
      return trackedRanges.track(range);
    },

    replaceRange(request: ReplaceRangeRequest): ReplaceRangeResult {
      return trackedRanges.replaceRange(request);
    },

    setMarks(
      layer: string,
      marks: readonly EditorMark[],
      options?: Readonly<{ version?: number }>,
    ): SetMarksResult {
      if (!alive()) return Object.freeze({ status: "disposed" });
      if (options?.version !== undefined && options.version !== version()) {
        return Object.freeze({ status: "stale" });
      }
      const st = current();
      const existingLayers = st.field(marksStateField).layers;
      const validated = validateAndBuildMarksLayer(layer, marks, st.doc, existingLayers);
      if (validated.status === "refused") {
        return validated;
      }
      dispatch({
        effects: setMarksLayerEffect.of({ layer, marks: validated.stored }),
      });
      return Object.freeze({
        status: "applied",
        applied: validated.applied,
        dropped: validated.dropped,
      });
    },

    runCommand(commandId: string): RunCommandResult {
      return executeEditorCommand(
        {
          isAlive: alive,
          isReadOnly: () => readOnly || mixedLineEndings,
          language,
          currentState: current,
          currentView: () => view,
          searchEnabled: () => searchEnabledFlag,
          getTextCommands: () => activeTextCommands,
          dispatch,
        },
        commandId,
      );
    },

    selection(): EditorDocumentSelection | null {
      if (!alive()) return null;
      const st = current();
      const sel = st.selection;
      return Object.freeze({
        version: st.field(versionField),
        main: Object.freeze({ from: sel.main.from, to: sel.main.to }),
        ranges: Object.freeze(sel.ranges.map((r) => Object.freeze({ from: r.from, to: r.to }))),
      });
    },

    reveal(range: EditorRange, options?: Readonly<{ select?: boolean }>): boolean {
      if (!alive() || !view) return false;
      const docLen = view.state.doc.length;
      if (
        !range ||
        !Number.isInteger(range.from) ||
        !Number.isInteger(range.to) ||
        range.from < 0 ||
        range.to < range.from ||
        range.to > docLen
      ) {
        return false;
      }
      view.dispatch({
        ...(options?.select ? { selection: { anchor: range.from, head: range.to } } : {}),
        effects: EditorView.scrollIntoView(range.from, { y: "center" }),
      });
      return true;
    },

    focus(): boolean {
      if (!alive() || !view) return false;
      view.focus();
      return true;
    },

    subscribe(listener: (event: EditorDocumentEvent) => void): () => void {
      if (!alive()) return () => {};
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },

    dispose,
  };

  const attachState = (): "free" | "attached" | "disposed" => {
    if (finalized || phase === "disposing" || phase === "disposed") return "disposed";
    return view !== null ? "attached" : "free";
  };

  const isViewCurrent = (generation: number): boolean =>
    (phase === "open" || phase === "delivering") && view !== null && viewFence.isCurrent(generation);

  const internals: DocumentInternals = Object.freeze({
    currentState: current,

    attach(nextView: EditorView) {
      if (attachState() !== "free") return { attached: false } as const;
      view = nextView;
      viewFence.advance();
      return { attached: true, scroll: scrollAnchor } as const;
    },

    attachState,

    canAttach: () => attachState() === "free",

    isViewCurrent,

    setTextCommands(generation: number, commands: readonly EditorTextCommand[]) {
      if (!isViewCurrent(generation)) return;
      activeTextCommands = commands;
    },

    getTextCommands: () => activeTextCommands,

    setSearchEnabled(generation: number, enabled: boolean) {
      if (!isViewCurrent(generation)) return;
      searchEnabledFlag = enabled;
    },

    detach(targetView: EditorView) {
      if (view !== targetView) return;
      state = targetView.state;
      scrollAnchor = targetView.scrollSnapshot();
      view = null;
      activeTextCommands = [];
      deliver("unmount");
    },

    onViewUpdate(update: ViewUpdate) {
      if (view !== update.view) return;
      state = update.state;
      onTransactions(update.transactions, update.state);
    },

    dispatch,

    applyExternalChange,

    addTransactionListener(listener) {
      if (!alive()) return () => {};
      txListeners.add(listener);
      return () => {
        txListeners.delete(listener);
      };
    },

    setReadOnly(nextReadOnly: boolean) {
      if (mixedLineEndings || !alive()) return;
      if (readOnly === nextReadOnly) return;
      readOnly = nextReadOnly;
      const effects = [
        compartments.readOnly.reconfigure(EditorState.readOnly.of(readOnly)),
        ...(view ? [compartments.editable.reconfigure(EditorView.editable.of(!readOnly))] : []),
      ];
      if (view) {
        view.dispatch({ effects });
      } else {
        state = state.update({ effects }).state;
      }
    },

    onDisposed(listener: () => void) {
      if (finalized || phase === "disposed") {
        return () => {};
      }
      disposeListeners.add(listener);
      return () => {
        disposeListeners.delete(listener);
      };
    },

    outwardText,
    deliver,
    requestSave,
    fence,
    lineBreakKind: kind,
    mixedLineEndings,
    viewGeneration: () => viewFence.current(),
    scrollSnapshot: () => scrollAnchor,
  });

  internalsMap.set(handle, internals);
  liveDocumentSet.add(handle);
  return handle;
}
