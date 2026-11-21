import {
  EMPTY_DRAFT,
  actionToDraft,
  type ActionItem,
  type DraftAction,
} from "./actionBoardModel";

export type DraftField = keyof DraftAction;

/**
 * The detail editor's state for one selected item.
 *
 * Ownership is per field. `base` holds, for every field, the last value the
 * editor saved or adopted from the store. A field whose `draft` value differs
 * from its `base` is the user's: no refresh writes over it, including the echo
 * of the editor's own save. Every other field follows the store. When another
 * writer changes a field the user owns, the user's text stays, `base` takes
 * the other value (so Save still writes the user's text, now knowingly over
 * it) and the field is listed in `conflicts` until the user saves, takes the
 * other version, or types the same value.
 */
export type DraftEditor = {
  itemId: string | null;
  draft: DraftAction;
  base: DraftAction;
  conflicts: ReadonlySet<DraftField>;
  /**
   * Saves sent since the editor last had none out, oldest first, settled or
   * not. While a newer save of a field is still out, the store echoing an
   * OLDER sent value of that field is not a change by anyone: it never moves
   * the field. Cleared once every one has settled.
   */
  pending?: ReadonlyArray<{ revision: number; saved: DraftAction; settled: boolean }>;
};

const NO_CONFLICTS: ReadonlySet<DraftField> = new Set();

function sameValue(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

function draftFields(draft: DraftAction): DraftField[] {
  return Object.keys(draft) as DraftField[];
}

export function draftEditorFor(item: ActionItem | null): DraftEditor {
  if (!item) {
    return { itemId: null, draft: EMPTY_DRAFT, base: EMPTY_DRAFT, conflicts: NO_CONFLICTS };
  }
  const draft = actionToDraft(item);
  return { itemId: item.id, draft, base: draft, conflicts: NO_CONFLICTS };
}

/** An echo of an older save still in flight behind a newer one of the same field. */
function isOlderPendingEcho(editor: DraftEditor, field: DraftField, value: unknown): boolean {
  const sent = editor.pending ?? [];
  const out = sent.filter((entry) => !entry.settled);
  if (!out.length) return false;
  const newest = out[out.length - 1];
  if (sameValue(value, newest.saved[field])) return false;
  return sent.some(
    (entry) => entry.revision < newest.revision && sameValue(entry.saved[field], value),
  );
}

/** Fold the store's current item into the editor without touching the user's fields. */
export function reconcileDraftEditor(
  editor: DraftEditor,
  item: ActionItem | null,
): DraftEditor {
  if (!item || editor.itemId !== item.id) return draftEditorFor(item);
  const incoming = actionToDraft(item);
  const draft = { ...editor.draft } as Record<DraftField, unknown>;
  const base = { ...editor.base } as Record<DraftField, unknown>;
  const conflicts = new Set(editor.conflicts);
  let changed = false;
  for (const field of draftFields(incoming)) {
    const next = incoming[field];
    if (isOlderPendingEcho(editor, field, next)) continue;
    const owned = !sameValue(editor.draft[field], editor.base[field]);
    if (!owned) {
      if (!sameValue(draft[field], next)) {
        draft[field] = next;
        changed = true;
      }
      if (!sameValue(base[field], next)) {
        base[field] = next;
        changed = true;
      }
      if (conflicts.delete(field)) changed = true;
      continue;
    }
    // The user's field. The value the editor itself sent or last saw is not
    // a change by anyone else; anything else is.
    if (sameValue(next, editor.base[field])) continue;
    base[field] = next;
    changed = true;
    if (sameValue(next, editor.draft[field])) conflicts.delete(field);
    else conflicts.add(field);
  }
  if (!changed) return editor;
  return {
    itemId: editor.itemId,
    draft: draft as DraftAction,
    base: base as DraftAction,
    conflicts,
    pending: editor.pending,
  };
}

export function editDraft(editor: DraftEditor, patch: Partial<DraftAction>): DraftEditor {
  const draft = { ...editor.draft, ...patch };
  let conflicts = editor.conflicts;
  for (const field of editor.conflicts) {
    if (!sameValue(draft[field], editor.base[field])) continue;
    if (conflicts === editor.conflicts) conflicts = new Set(editor.conflicts);
    (conflicts as Set<DraftField>).delete(field);
  }
  return { ...editor, draft, conflicts };
}

/** After a save: the saved values are now what the editor last sent. */
export function markDraftSaved(editor: DraftEditor, saved: DraftAction): DraftEditor {
  return {
    itemId: editor.itemId,
    draft: saved,
    base: saved,
    conflicts: NO_CONFLICTS,
    pending: editor.pending,
  };
}

/** A save is sent: as `markDraftSaved`, and it is pending until settled. */
export function beginDraftSave(
  editor: DraftEditor,
  saved: DraftAction,
  revision: number,
): DraftEditor {
  return {
    ...markDraftSaved(editor, saved),
    pending: [...(editor.pending ?? []), { revision, saved, settled: false }],
  };
}

/** A save settled (either way): it is no longer pending. */
export function settleDraftSave(editor: DraftEditor, revision: number): DraftEditor {
  const sent = editor.pending ?? [];
  if (!sent.some((entry) => entry.revision === revision && !entry.settled)) return editor;
  const next = sent.map((entry) => (entry.revision === revision ? { ...entry, settled: true } : entry));
  return { ...editor, pending: next.every((entry) => entry.settled) ? [] : next };
}

/**
 * After a refused save: every field the save had made its own again belongs
 * to the user, so the editor stays "Unsaved" and a refresh cannot replace the
 * user's values with the stored ones. A field another writer changed since
 * the save keeps that writer's value as its base.
 */
export function markDraftSaveFailed(
  editor: DraftEditor,
  saved: DraftAction,
  previousBase: DraftAction,
): DraftEditor {
  const base = { ...editor.base } as Record<DraftField, unknown>;
  let changed = false;
  for (const field of draftFields(saved)) {
    if (!sameValue(editor.base[field], saved[field])) continue;
    if (sameValue(base[field], previousBase[field])) continue;
    base[field] = previousBase[field];
    changed = true;
  }
  return changed ? { ...editor, base: base as DraftAction } : editor;
}

/** Take the other writer's value for a conflicted field. */
export function takeOtherDraftValue(editor: DraftEditor, field: DraftField): DraftEditor {
  const conflicts = new Set(editor.conflicts);
  conflicts.delete(field);
  return {
    ...editor,
    draft: { ...editor.draft, [field]: editor.base[field] },
    conflicts,
  };
}

export function isDraftDirty(editor: DraftEditor): boolean {
  return draftFields(editor.draft).some(
    (field) => !sameValue(editor.draft[field], editor.base[field]),
  );
}

/** Conflicted fields the user still owns, each with the other writer's value. */
export function draftConflicts(
  editor: DraftEditor,
): Array<{ field: DraftField; otherValue: DraftAction[DraftField] }> {
  return [...editor.conflicts]
    .filter((field) => !sameValue(editor.draft[field], editor.base[field]))
    .map((field) => ({ field, otherValue: editor.base[field] }));
}
