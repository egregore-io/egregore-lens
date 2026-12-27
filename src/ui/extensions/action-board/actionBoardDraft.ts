import {
  EMPTY_DRAFT,
  actionToDraft,
  type ActionItem,
  type DraftAction,
} from "./actionBoardModel";

export type DraftField = keyof DraftAction;

/**
 * One save the editor sent. Saves are numbered by request revision, and a
 * field's base is owned by the revision that last set it (`owners`; absent
 * means adopted from the store). Settling a save applies only to the fields
 * that revision still owns; ownership is never inferred from equal values.
 */
type SaveRecord = {
  revision: number;
  state: "pending" | "accepted" | "refused";
  /** The fields the user had edited when this save was sent. */
  edited: ReadonlySet<DraftField>;
  /** Each field's base and its owner just before this save took it. */
  previous: Readonly<Record<string, { value: unknown; owner: number }>>;
  /**
   * The backend's accepted result (its values, normalised and assigned
   * fields included), kept even when newer saves or the user hold every
   * field, so a newer refusal can restore it instead of what was sent.
   */
  accepted?: DraftAction;
};

/**
 * The detail editor's state for one selected item (C38).
 *
 * Ownership is per field and explicit. A field the user edited since its
 * base was last set (`edited`) is the user's: no refresh writes over it,
 * including the echo of the editor's own save. Every other field follows the
 * store. While a save that owns a field's base is out, the store's value for
 * that field is not read at all: the save's own answer decides. When another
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
  edited: ReadonlySet<DraftField>;
  /** The save revision that set each field's base; absent: the store's. */
  owners: Readonly<Partial<Record<DraftField, number>>>;
  /** Sent saves, oldest first, kept until none is pending. */
  saves: readonly SaveRecord[];
};

const NO_CONFLICTS: ReadonlySet<DraftField> = new Set();
const NO_FIELDS: ReadonlySet<DraftField> = new Set();

function sameValue(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

function draftFields(draft: DraftAction): DraftField[] {
  return Object.keys(draft) as DraftField[];
}

export function draftEditorFor(item: ActionItem | null): DraftEditor {
  const draft = item ? actionToDraft(item) : EMPTY_DRAFT;
  return {
    itemId: item?.id ?? null,
    draft,
    base: draft,
    conflicts: NO_CONFLICTS,
    edited: NO_FIELDS,
    owners: {},
    saves: [],
  };
}

function ownerOf(editor: DraftEditor, field: DraftField): number {
  return editor.owners[field] ?? 0;
}

function heldByPendingSave(editor: DraftEditor, field: DraftField): boolean {
  const owner = ownerOf(editor, field);
  return owner !== 0 && editor.saves.some((save) => save.revision === owner && save.state === "pending");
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
  const owners = { ...editor.owners };
  const conflicts = new Set(editor.conflicts);
  let changed = false;
  for (const field of draftFields(incoming)) {
    // A save that set this field is out; its answer, not the store, decides.
    if (heldByPendingSave(editor, field)) continue;
    const next = incoming[field];
    if (sameValue(next, base[field])) continue;
    base[field] = next;
    delete owners[field];
    changed = true;
    if (!editor.edited.has(field)) {
      draft[field] = next;
      conflicts.delete(field);
    } else if (sameValue(next, draft[field])) {
      conflicts.delete(field);
    } else {
      conflicts.add(field);
    }
  }
  if (!changed) return editor;
  return {
    ...editor,
    draft: draft as DraftAction,
    base: base as DraftAction,
    owners,
    conflicts,
  };
}

export function editDraft(editor: DraftEditor, patch: Partial<DraftAction>): DraftEditor {
  const draft = { ...editor.draft, ...patch };
  const edited = new Set(editor.edited);
  for (const field of Object.keys(patch) as DraftField[]) edited.add(field);
  let conflicts = editor.conflicts;
  for (const field of editor.conflicts) {
    if (!sameValue(draft[field], editor.base[field])) continue;
    if (conflicts === editor.conflicts) conflicts = new Set(editor.conflicts);
    (conflicts as Set<DraftField>).delete(field);
  }
  return { ...editor, draft, conflicts, edited };
}

/** A save already accepted: the saved values are what the store now holds. */
export function markDraftSaved(editor: DraftEditor, saved: DraftAction): DraftEditor {
  return {
    ...editor,
    draft: saved,
    base: saved,
    conflicts: NO_CONFLICTS,
    edited: NO_FIELDS,
    owners: {},
  };
}

/**
 * Save request `revision` is sent with `saved` (the whole draft). It owns
 * every field's base until it settles or a newer save takes the field, and
 * remembers what each base was before, and which fields were the user's.
 */
export function beginDraftSave(
  editor: DraftEditor,
  saved: DraftAction,
  revision: number,
): DraftEditor {
  const previous: Record<string, { value: unknown; owner: number }> = {};
  const owners: Partial<Record<DraftField, number>> = {};
  for (const field of draftFields(saved)) {
    previous[field] = { value: editor.base[field], owner: ownerOf(editor, field) };
    owners[field] = revision;
  }
  return {
    itemId: editor.itemId,
    draft: saved,
    base: saved,
    conflicts: NO_CONFLICTS,
    edited: NO_FIELDS,
    owners,
    saves: [
      ...editor.saves,
      { revision, state: "pending", edited: editor.edited, previous },
    ],
  };
}

/**
 * Save request `revision` settled. Accepted: the result is kept in the
 * history, and the fields it still owns take the backend's accepted values
 * from `accepted` (the save's own result, not a cache that may be stale); a
 * field the user edited since keeps the user's text over that base.
 * Refused: each field it still owns goes back past any earlier saves that
 * were refused too, to the nearest earlier accepted result (its values, not
 * what it sent), a pending save's sent value, or the store's; a field
 * the user had edited in this save or one of those refused earlier saves is
 * the user's again (still "Unsaved"). A field a newer save took is not
 * touched either way.
 */
export function settleDraftSave(
  editor: DraftEditor,
  revision: number,
  outcome: "accepted" | "refused",
  accepted?: ActionItem | null,
): DraftEditor {
  const record = editor.saves.find((save) => save.revision === revision);
  if (!record || record.state !== "pending") return editor;
  const acceptedValues =
    outcome === "accepted" && accepted && accepted.id === editor.itemId ? actionToDraft(accepted) : undefined;
  const saves = editor.saves.map((save) =>
    save.revision === revision
      ? { ...save, state: outcome, ...(acceptedValues ? { accepted: acceptedValues } : {}) }
      : save,
  );
  let draft = editor.draft;
  let base = editor.base;
  let owners = editor.owners;
  let edited = editor.edited;
  if (acceptedValues) {
    const stored = acceptedValues as Record<DraftField, unknown>;
    const nextDraft = { ...editor.draft } as Record<DraftField, unknown>;
    const nextBase = { ...editor.base } as Record<DraftField, unknown>;
    for (const field of draftFields(editor.draft)) {
      // Only what this revision still owns: a newer save's field is not touched.
      if (ownerOf(editor, field) !== revision) continue;
      nextBase[field] = stored[field];
      if (!editor.edited.has(field)) nextDraft[field] = stored[field];
    }
    draft = nextDraft as DraftAction;
    base = nextBase as DraftAction;
  }
  if (outcome === "refused") {
    const nextDraft = { ...editor.draft } as Record<DraftField, unknown>;
    const nextBase = { ...editor.base } as Record<DraftField, unknown>;
    const nextOwners = { ...editor.owners };
    const nextEdited = new Set(editor.edited);
    for (const field of draftFields(editor.draft)) {
      if (ownerOf(editor, field) !== revision) continue;
      let previous = record.previous[field];
      let usersEdit = record.edited.has(field);
      let restoring: SaveRecord | undefined;
      while (previous && previous.owner !== 0) {
        const earlier = saves.find((save) => save.revision === previous.owner);
        if (!earlier || earlier.state !== "refused") {
          restoring = earlier;
          break;
        }
        usersEdit = usersEdit || earlier.edited.has(field);
        previous = earlier.previous[field];
      }
      // An accepted predecessor restores its canonical accepted result; a
      // pending one keeps what it sent (its own answer will settle it); the
      // store's base is the value adopted then.
      nextBase[field] =
        restoring?.state === "accepted" && restoring.accepted
          ? (restoring.accepted as Record<DraftField, unknown>)[field]
          : previous?.value;
      if (previous && previous.owner !== 0) nextOwners[field] = previous.owner;
      else delete nextOwners[field];
      if (usersEdit) nextEdited.add(field);
      else if (!nextEdited.has(field)) nextDraft[field] = nextBase[field];
    }
    draft = nextDraft as DraftAction;
    base = nextBase as DraftAction;
    owners = nextOwners;
    edited = nextEdited;
  }
  const stillOut = saves.some((save) => save.state === "pending");
  return {
    ...editor,
    draft,
    base,
    edited,
    // With nothing out, accepted owners are as good as the store's.
    owners: stillOut ? owners : {},
    saves: stillOut ? saves : [],
  };
}

/** Take the other writer's value for a conflicted field. */
export function takeOtherDraftValue(editor: DraftEditor, field: DraftField): DraftEditor {
  const conflicts = new Set(editor.conflicts);
  conflicts.delete(field);
  const edited = new Set(editor.edited);
  edited.delete(field);
  return {
    ...editor,
    draft: { ...editor.draft, [field]: editor.base[field] },
    conflicts,
    edited,
  };
}

/**
 * Every field edited by the user that has not yet been committed by an accepted
 * save: current edits plus edits carried by any unaccepted save newer than the
 * latest accepted save. Keeps sparse saves from dropping fields that an earlier
 * in-flight save has not landed yet, while never re-sending untouched fields.
 */
export function unacceptedEditedFields(editor: DraftEditor): Set<DraftField> {
  const latestAcceptedRevision = editor.saves.reduce(
    (max, save) => (save.state === "accepted" && save.revision > max ? save.revision : max),
    0,
  );
  const fields = new Set<DraftField>(editor.edited);
  for (const save of editor.saves) {
    if (save.revision > latestAcceptedRevision) {
      for (const field of save.edited) {
        fields.add(field);
      }
    }
  }
  return fields;
}

/** "Unsaved": a field the user owns holds something other than its base. */
export function isDraftDirty(editor: DraftEditor): boolean {
  return [...editor.edited].some((field) => !sameValue(editor.draft[field], editor.base[field]));
}

/** Conflicted fields the user still owns, each with the other writer's value. */
export function draftConflicts(
  editor: DraftEditor,
): Array<{ field: DraftField; otherValue: DraftAction[DraftField] }> {
  return [...editor.conflicts]
    .filter((field) => !sameValue(editor.draft[field], editor.base[field]))
    .map((field) => ({ field, otherValue: editor.base[field] }));
}
