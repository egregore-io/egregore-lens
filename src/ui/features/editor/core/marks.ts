import { StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { isValidEditorRange } from "./ranges";
import {
  EDITOR_LIMITS,
  MARK_TONES,
  type EditorMark,
  type EditorRange,
  type MarkTone,
  type SetMarksResult,
} from "./types";

/** Every MarkTone maps strictly to a CSS token defined in src/ui/design/foundations/tokens.css. */
export const MARK_TONE_TOKENS: Readonly<Record<MarkTone, string>> = Object.freeze({
  neutral: "--lens-text-muted",
  accent: "--lens-accent",
  positive: "--lens-good",
  warning: "--lens-warning",
  danger: "--lens-danger",
  info: "--lens-project-blue",
});

const CLASS_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MARK_KINDS = new Set<EditorMark["kind"]>(["highlight", "underline", "strike", "insert"]);
const MARK_TONE_SET = new Set<string>(MARK_TONES);

function codePointLength(value: string): number {
  let count = 0;
  for (const _cp of value) count += 1;
  return count;
}

export type StoredMark = Readonly<{
  layer: string;
  id: string;
  from: number;
  to: number;
  kind: EditorMark["kind"];
  tone: MarkTone;
  className?: string;
  text?: string;
  hint?: string;
  actions?: readonly Readonly<{ id: string; label: string }>[];
}>;

export type MarksState = ReadonlyMap<string, readonly StoredMark[]>;

export const setMarksLayerEffect = StateEffect.define<
  Readonly<{ layer: string; marks: readonly StoredMark[] }>
>();

class InsertMarkWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly tone: MarkTone,
    readonly className?: string,
  ) {
    super();
  }

  eq(other: InsertMarkWidget): boolean {
    return (
      other.text === this.text &&
      other.tone === this.tone &&
      other.className === this.className
    );
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = this.className
      ? `lens-editor-mark lens-editor-mark-insert lens-editor-mark-${this.tone} ${this.className}`
      : `lens-editor-mark lens-editor-mark-insert lens-editor-mark-${this.tone}`;
    span.style.color = `var(${MARK_TONE_TOKENS[this.tone]})`;
    span.textContent = this.text;
    return span;
  }
}

function buildDecorations(layers: MarksState): DecorationSet {
  const ranges: ReturnType<Decoration["range"]>[] = [];
  for (const marks of layers.values()) {
    for (const mark of marks) {
      const toneVar = `var(${MARK_TONE_TOKENS[mark.tone]})`;
      if (mark.kind === "insert") {
        ranges.push(
          Decoration.widget({
            widget: new InsertMarkWidget(mark.text ?? "", mark.tone, mark.className),
            side: 1,
          }).range(mark.from),
        );
      } else if (mark.to > mark.from) {
        const cls = mark.className
          ? `lens-editor-mark lens-editor-mark-${mark.kind} lens-editor-mark-${mark.tone} ${mark.className}`
          : `lens-editor-mark lens-editor-mark-${mark.kind} lens-editor-mark-${mark.tone}`;
        const style =
          mark.kind === "underline"
            ? `text-decoration: underline; text-decoration-color: ${toneVar};`
            : mark.kind === "strike"
              ? `text-decoration: line-through; text-decoration-color: ${toneVar};`
              : `background-color: color-mix(in srgb, ${toneVar} 20%, transparent);`;
        // No `title` attribute: hints are rendered via accessible tooltip + polite live region.
        ranges.push(
          Decoration.mark({
            class: cls,
            attributes: {
              style,
              "data-lens-mark-layer": mark.layer,
              "data-lens-mark-id": mark.id,
            },
          }).range(mark.from, mark.to),
        );
      }
    }
  }
  return Decoration.set(ranges, true);
}

export const marksStateField = StateField.define<{
  layers: MarksState;
  decorations: DecorationSet;
}>({
  create() {
    return {
      layers: new Map(),
      decorations: Decoration.none,
    };
  },
  update(value, tr) {
    let changed = false;
    let nextLayers = value.layers;

    if (tr.docChanged && nextLayers.size > 0) {
      const mapped = new Map<string, readonly StoredMark[]>();
      for (const [layer, list] of nextLayers.entries()) {
        const nextList: StoredMark[] = [];
        for (const m of list) {
          const from = tr.changes.mapPos(m.from, 1);
          const to = m.kind === "insert" ? from : tr.changes.mapPos(m.to, -1);
          if (m.kind !== "insert" && to <= from) continue;
          nextList.push(Object.freeze({ ...m, from, to }));
        }
        if (nextList.length > 0) {
          mapped.set(layer, Object.freeze(nextList));
        }
      }
      nextLayers = mapped;
      changed = true;
    }

    for (const effect of tr.effects) {
      if (effect.is(setMarksLayerEffect)) {
        const updated = new Map(nextLayers);
        if (effect.value.marks.length === 0) {
          updated.delete(effect.value.layer);
        } else {
          updated.set(effect.value.layer, effect.value.marks);
        }
        nextLayers = updated;
        changed = true;
      }
    }

    if (!changed) return value;
    return {
      layers: nextLayers,
      decorations: buildDecorations(nextLayers),
    };
  },
  provide: (field) => EditorView.decorations.from(field, (v) => v.decorations),
});

function validateMark(
  layer: string,
  raw: EditorMark,
  doc: Text,
): StoredMark | null {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.id !== "string" || !EDITOR_LIMITS.markLayerName.test(raw.id)) {
    return null;
  }
  if (!MARK_KINDS.has(raw.kind)) return null;
  if (typeof raw.tone !== "string" || !MARK_TONE_SET.has(raw.tone)) return null;
  if (!isValidEditorRange(doc, raw.range)) return null;
  if (raw.kind !== "insert" && raw.range.from === raw.range.to) return null;

  let className: string | undefined;
  if (raw.className !== undefined) {
    if (typeof raw.className !== "string" || !CLASS_NAME_PATTERN.test(raw.className)) {
      return null;
    }
    className = raw.className;
  }

  let text: string | undefined;
  if (raw.text !== undefined) {
    if (
      raw.kind !== "insert" ||
      typeof raw.text !== "string" ||
      codePointLength(raw.text) > EDITOR_LIMITS.markText
    ) {
      return null;
    }
    text = raw.text;
  }

  let hint: string | undefined;
  if (raw.hint !== undefined) {
    if (typeof raw.hint !== "string" || codePointLength(raw.hint) > EDITOR_LIMITS.markHint) {
      return null;
    }
    hint = raw.hint;
  }

  let actions: readonly Readonly<{ id: string; label: string }>[] | undefined;
  if (raw.actions !== undefined) {
    if (!Array.isArray(raw.actions) || raw.actions.length > EDITOR_LIMITS.markActions) {
      return null;
    }
    const validActions: Readonly<{ id: string; label: string }>[] = [];
    for (const action of raw.actions) {
      if (
        !action ||
        typeof action !== "object" ||
        typeof action.id !== "string" ||
        !EDITOR_LIMITS.markLayerName.test(action.id) ||
        typeof action.label !== "string" ||
        codePointLength(action.label) < 1 ||
        codePointLength(action.label) > EDITOR_LIMITS.markActionLabel
      ) {
        return null;
      }
      validActions.push(Object.freeze({ id: action.id, label: action.label }));
    }
    actions = Object.freeze(validActions);
  }

  return Object.freeze({
    layer,
    id: raw.id,
    from: raw.range.from,
    to: raw.range.to,
    kind: raw.kind,
    tone: raw.tone,
    ...(className ? { className } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(hint !== undefined ? { hint } : {}),
    ...(actions ? { actions } : {}),
  });
}

export function validateAndBuildMarksLayer(
  layer: string,
  marks: readonly EditorMark[],
  doc: Text,
  existingLayers: MarksState,
):
  | Readonly<{ status: "ok"; stored: readonly StoredMark[]; applied: number; dropped: number }>
  | Readonly<{ status: "refused"; reason: "invalid-layer" | "layer-limit" }> {
  if (typeof layer !== "string" || !EDITOR_LIMITS.markLayerName.test(layer)) {
    return Object.freeze({ status: "refused", reason: "invalid-layer" });
  }
  if (!Array.isArray(marks)) {
    return Object.freeze({ status: "refused", reason: "invalid-layer" });
  }
  if (
    marks.length > 0 &&
    !existingLayers.has(layer) &&
    existingLayers.size >= EDITOR_LIMITS.markLayers
  ) {
    return Object.freeze({ status: "refused", reason: "layer-limit" });
  }

  const stored: StoredMark[] = [];
  let dropped = 0;
  for (const raw of marks) {
    if (stored.length >= EDITOR_LIMITS.marksPerLayer) {
      dropped += 1;
      continue;
    }
    const valid = validateMark(layer, raw, doc);
    if (valid) {
      stored.push(valid);
    } else {
      dropped += 1;
    }
  }
  return Object.freeze({
    status: "ok",
    stored: Object.freeze(stored),
    applied: stored.length,
    dropped,
  });
}

export function marksAtPosition(layers: MarksState, pos: number): readonly StoredMark[] {
  const hits: StoredMark[] = [];
  for (const list of layers.values()) {
    for (const mark of list) {
      if (pos >= mark.from && pos <= mark.to) {
        hits.push(mark);
      }
    }
  }
  return hits;
}

export type { SetMarksResult, EditorRange };
