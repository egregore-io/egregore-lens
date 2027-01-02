// A project board's columns, administered on the board itself (C37
// "Columns"): the column's menu renames in place, recolours, re-kinds,
// moves it, counts it in metrics or not (C-114: off, its tickets stay and are
// counted nowhere), makes it the column new tickets start in, or deletes it (asking
// where its tickets go); Add column sits after the last column. Visual
// first: a dot in the column's colour, the name, the count; words behind the
// menu. Every write goes through the board's own column door and a refusal
// is shown, never swallowed.
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { MoreHorizontal, Plus } from "lucide-react";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Input,
  Select,
} from "@/ui/design/primitives";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import {
  COLUMN_COLOURS,
  COLUMN_KIND_LABEL,
  COLUMN_KINDS,
  boardIntentCurrent,
  captureBoardIntent,
  columnsState,
  dispatchBoardGesture,
  reportBoardGesture,
  type BoardIntent,
  type ActionColumn,
  type ActionColumnKind,
  type ActionColumnsAdmin,
  type ActionColumnsResult,
} from "./actionBoardColumns";
import { said } from "@/lib/boardWord";

const COLOUR_LABEL: Record<(typeof COLUMN_COLOURS)[number], string> = {
  "": "No colour",
  red: "Red",
  orange: "Orange",
  amber: "Amber",
  green: "Green",
  blue: "Blue",
  indigo: "Indigo",
  purple: "Purple",
  pink: "Pink",
};

export type ColumnAdminState = {
  /** The project scope the board shows now. */
  scope: string;
  renaming: string | null;
  deleting: string | null;
  /** The intent the open rename field or delete confirmation carries (from the control that opened it). */
  renamingIntent: BoardIntent | null;
  deletingIntent: BoardIntent | null;
  setRenaming(id: string | null, intent?: BoardIntent | null): void;
  setDeleting(id: string | null, intent?: BoardIntent | null): void;
  /** A kind change waiting for confirmation (the board's only Done column), and its intent. */
  rekinding: { id: string; kind: ActionColumnKind } | null;
  rekindingIntent: BoardIntent | null;
  setRekinding(choice: { id: string; kind: ActionColumnKind } | null, intent?: BoardIntent | null): void;
  /** An intent for a control displayed or opened now, on this scope. */
  intent(columnId: string): BoardIntent;
  /** Every column write goes through the one dispatch, with the intent it carries. */
  run(intent: BoardIntent | null, write: () => Promise<unknown>): void;
};

/**
 * Column administration by intent (board feature successor):
 * a menu, a rename field, a delete confirmation or the add form carries the
 * intent taken when it was OPENED (visit, project scope, column, columns
 * authoritative). It shows only while that intent stands on the board shown
 * (same visit, same scope, columns loaded), and every write goes through
 * `dispatchBoardGesture`, which checks it again before the writer is taken.
 * A confirmation opened on p1 never acts on p2; a lapsed authority refuses;
 * a menu of a retired visit arms nothing on the next one.
 */
export function useColumnAdminState(scope: string, onError: (message: string | null) => void): ColumnAdminState {
  const [renamingOn, setRenamingOn] = useState<{ id: string; intent: BoardIntent } | null>(null);
  const [deletingOn, setDeletingOn] = useState<{ id: string; intent: BoardIntent } | null>(null);
  const [rekindingOn, setRekindingOn] = useState<{ id: string; kind: ActionColumnKind; intent: BoardIntent } | null>(null);
  const loaded = columnsState(scope) === "loaded";
  const stands = (entry: { intent: BoardIntent } | null) =>
    Boolean(entry && loaded && boardIntentCurrent(entry.intent, scope));
  const intent = (columnId: string) => captureBoardIntent(scope, columnId, true);
  return {
    scope,
    renaming: stands(renamingOn) ? renamingOn!.id : null,
    deleting: stands(deletingOn) ? deletingOn!.id : null,
    renamingIntent: stands(renamingOn) ? renamingOn!.intent : null,
    deletingIntent: stands(deletingOn) ? deletingOn!.intent : null,
    setRenaming: (id, given) => setRenamingOn(id === null ? null : { id, intent: given ?? intent(id) }),
    setDeleting: (id, given) => setDeletingOn(id === null ? null : { id, intent: given ?? intent(id) }),
    rekinding: stands(rekindingOn) ? { id: rekindingOn!.id, kind: rekindingOn!.kind } : null,
    rekindingIntent: stands(rekindingOn) ? rekindingOn!.intent : null,
    setRekinding: (choice, given) => setRekindingOn(choice === null ? null : { ...choice, intent: given ?? intent(choice.id) }),
    intent,
    run(given, write) {
      onError(null);
      if (!given) return;
      reportBoardGesture(
        given,
        dispatchBoardGesture(given, write, { shownScope: scope }),
        onError,
        (error) => humanErrorMessage(error, "Could not update column."),
      );
    },
  };
}

/** Renaming a column in place: Enter or leaving saves, Escape keeps the name. */
export function ColumnRename({ column, admin, state }: {
  column: ActionColumn;
  admin: ActionColumnsAdmin;
  state: ColumnAdminState;
}) {
  const input = useRef<HTMLInputElement>(null);
  const settled = useRef(false);
  // Only a blur after the field had focus saves (the closing menu still holds focus when this mounts).
  const focused = useRef(false);
  // The intent of the control that opened the field.
  const opened = state.renamingIntent;
  useEffect(() => {
    const timer = window.setTimeout(() => {
      input.current?.focus();
      input.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  const save = (value: string) => {
    if (settled.current) return;
    settled.current = true;
    state.setRenaming(null);
    const name = value.trim();
    if (name && name !== column.name) state.run(opened, () => admin.update(column.id, { name }));
  };
  return (
    <Input
      ref={input}
      aria-label={`Rename ${column.name}`}
      className="lens-board-column-rename"
      defaultValue={column.name}
      maxLength={64}
      onFocus={() => { focused.current = true; }}
      onBlur={(event) => { if (focused.current) save(event.currentTarget.value); }}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
        if (isImeComposing(event)) return;
        if (event.key === "Enter") save(event.currentTarget.value);
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          settled.current = true;
          state.setRenaming(null);
        }
      }}
    />
  );
}

/** A project board column's menu: rename, kind, colour, move, start column, delete. */
export function ColumnMenu({ column, board, admin, state }: {
  column: ActionColumn;
  board: ActionColumnsResult;
  admin: ActionColumnsAdmin;
  state: ColumnAdminState;
}) {
  const index = board.columns.findIndex((entry) => entry.id === column.id);
  const ids = board.columns.map((entry) => entry.id);
  const fallback = board.fallback_id === column.id;
  // Rename moves focus into the title field: the closing menu must not take it back.
  const renaming = useRef(false);
  // The menu carries the intent taken when it OPENED; it shows only while that stands.
  const [openWith, setOpenWith] = useState<BoardIntent | null>(null);
  const open = Boolean(openWith && boardIntentCurrent(openWith, state.scope));
  const move = (offset: number) => {
    const next = [...ids];
    const [moved] = next.splice(index, 1);
    next.splice(index + offset, 0, moved);
    state.run(openWith, () => admin.reorder(next));
  };
  return (
    <DropdownMenu open={open} onOpenChange={(next) => setOpenWith(next ? state.intent(column.id) : null)}>
        <DropdownMenuTrigger asChild>
          <button type="button" className="lens-board-column-menu" aria-label={`Column menu: ${column.name}`} title={`${column.name}: ${COLUMN_KIND_LABEL[column.kind]}`}>
            <MoreHorizontal aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" onCloseAutoFocus={(event) => {
          if (!renaming.current) return;
          renaming.current = false;
          event.preventDefault();
        }}>
          <DropdownMenuItem onSelect={() => { renaming.current = true; state.setRenaming(column.id, openWith); }}>Rename</DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Kind: {COLUMN_KIND_LABEL[column.kind]}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup value={column.kind} onValueChange={(value) => {
                const kind = value as ActionColumnKind;
                // The board's only Done column asks first: nothing else is re-kinded for it.
                if (onlyDoneColumn(board, column) && kind !== "done") state.setRekinding({ id: column.id, kind }, openWith);
                else state.run(openWith, () => admin.update(column.id, { kind }));
              }}>
                {COLUMN_KINDS.map((kind) => (
                  <DropdownMenuRadioItem key={kind} value={kind} disabled={fallback && kind !== "not_started"}>
                    {COLUMN_KIND_LABEL[kind]}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Colour</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={column.colour} onValueChange={(colour) => state.run(openWith, () => admin.update(column.id, { colour }))}>
            {COLUMN_COLOURS.map((colour) => (
              <DropdownMenuRadioItem key={colour || "none"} value={colour}>
                <span className="lens-board-column-swatch" data-colour={colour || undefined} aria-hidden="true" />
                {COLOUR_LABEL[colour]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={index <= 0} onSelect={() => move(-1)}>Move left</DropdownMenuItem>
          <DropdownMenuItem disabled={index >= ids.length - 1} onSelect={() => move(1)}>Move right</DropdownMenuItem>
          <DropdownMenuCheckboxItem
            checked={column.counts_in_metrics !== false}
            title={said(state.scope, "Off: its tickets stay here and are left out of the header, quick pills, scope counts, Overview and reports")}
            onCheckedChange={(checked) => state.run(openWith, () => admin.update(column.id, { counts_in_metrics: checked === true }))}
          >
            Count in metrics
          </DropdownMenuCheckboxItem>
          {column.kind === "not_started" ? (
            <DropdownMenuItem disabled={fallback} onSelect={() => state.run(openWith, () => admin.setFallback(column.id))}>
              {fallback ? said(state.scope, "New tickets start here") : said(state.scope, "Start new tickets here")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={fallback}
            title={fallback ? said(state.scope, "New tickets start here: choose another start column first") : undefined}
            onSelect={() => state.setDeleting(column.id, openWith)}
          >
            Delete column
          </DropdownMenuItem>
        </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Deleting a column: where its tickets go (another column of the same board), then Delete. */
export function DeleteColumnPanel({ column, board, count, admin, state }: {
  column: ActionColumn;
  board: ActionColumnsResult;
  count: number;
  admin: ActionColumnsAdmin;
  state: ColumnAdminState;
}) {
  const others = board.columns.filter((entry) => entry.id !== column.id);
  const [destination, setDestination] = useState(
    others.find((entry) => entry.id === board.fallback_id)?.id ?? others[0]?.id ?? "",
  );
  const lastDone = onlyDoneColumn(board, column);
  return (
    <div
      className="lens-board-column-delete"
      role="group"
      aria-label={`Delete ${column.name}`}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !isImeComposing(event)) {
          event.preventDefault();
          event.stopPropagation();
          state.setDeleting(null);
        }
      }}
    >
      {lastDone ? <LastDoneWarning /> : null}
      <span className="lens-board-column-delete-count">{said(state.scope, count === 1 ? "1 ticket" : `${count} tickets`)}</span>
      <Select aria-label={said(state.scope, "Move its tickets to")} value={destination} onChange={(event) => setDestination(event.target.value)}>
        {others.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </Select>
      <span className="lens-board-column-delete-actions">
        <Button size="sm" variant="destructive" disabled={!destination} onClick={() => {
          const confirmed = state.deletingIntent;
          state.setDeleting(null);
          state.run(confirmed, () => admin.remove(column.id, destination));
        }}>{lastDone ? "Delete anyway" : "Delete"}</Button>
        <Button size="sm" variant="ghost" onClick={() => state.setDeleting(null)}>Cancel</Button>
      </span>
    </div>
  );
}

/** Whether this is the board's one column of the done kind (Mark done uses it). */
function onlyDoneColumn(board: ActionColumnsResult, column: ActionColumn): boolean {
  return column.kind === "done" && board.columns.filter((entry) => entry.kind === "done").length === 1;
}

function LastDoneWarning() {
  return (
    <span className="lens-board-column-warning" role="note">
      The only Done column: without it, Mark done is unavailable.
    </span>
  );
}

/** Changing the kind of the board's only Done column: asked first, never replaced by another. */
export function RekindColumnPanel({ column, board, admin, state }: {
  column: ActionColumn;
  board: ActionColumnsResult;
  admin: ActionColumnsAdmin;
  state: ColumnAdminState;
}) {
  const choice = state.rekinding;
  if (!choice || choice.id !== column.id) return null;
  return (
    <div
      className="lens-board-column-delete"
      role="group"
      aria-label={`Change the kind of ${column.name}`}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !isImeComposing(event)) {
          event.preventDefault();
          event.stopPropagation();
          state.setRekinding(null);
        }
      }}
    >
      {onlyDoneColumn(board, column) ? <LastDoneWarning /> : null}
      <span className="lens-board-column-delete-count">{COLUMN_KIND_LABEL[column.kind]} → {COLUMN_KIND_LABEL[choice.kind]}</span>
      <span className="lens-board-column-delete-actions">
        <Button size="sm" variant="destructive" onClick={() => {
          const confirmed = state.rekindingIntent;
          state.setRekinding(null);
          state.run(confirmed, () => admin.update(column.id, { kind: choice.kind }));
        }}>Change kind</Button>
        <Button size="sm" variant="ghost" onClick={() => state.setRekinding(null)}>Cancel</Button>
      </span>
    </div>
  );
}

/** After a project board's last column: add one with a name and a kind. */
export function AddColumn({ admin, state }: { admin: ActionColumnsAdmin; state: ColumnAdminState }) {
  // The form carries the intent taken when it OPENED; it shows only while that stands.
  const [openWith, setOpenWith] = useState<BoardIntent | null>(null);
  const open = Boolean(openWith && boardIntentCurrent(openWith, state.scope));
  const setOpen = (next: boolean) => setOpenWith(next ? state.intent("") : null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<ActionColumnKind>("active");
  if (!open) {
    return (
      <div className="lens-board-column-add">
        <button ref={addButtonRef} type="button" className="lens-board-column-add-button" aria-label="Add column" title="Add column" onClick={() => setOpen(true)}>
          <Plus aria-hidden="true" />
        </button>
      </div>
    );
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    state.run(openWith, () => admin.create({ name: trimmed, kind }));
    setOpen(false);
    setName("");
  };
  return (
    <form
      className="lens-board-column-add lens-board-column-add-form"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !isImeComposing(event)) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          window.setTimeout(() => addButtonRef.current?.focus(), 0);
        }
      }}
    >
      <Input autoFocus aria-label="Column name" placeholder="Column name" maxLength={64} value={name} onChange={(event) => setName(event.target.value)} />
      <fieldset className="lens-board-column-kinds">
        <legend className="lens-board-sr-only">Kind</legend>
        {COLUMN_KINDS.map((option) => (
          <label key={option} className="lens-board-column-kind" data-checked={option === kind ? "true" : undefined}>
            <input type="radio" name="column-kind" value={option} checked={option === kind} onChange={() => setKind(option)} />
            {COLUMN_KIND_LABEL[option]}
          </label>
        ))}
      </fieldset>
      <span className="lens-board-column-delete-actions">
        <Button size="sm" type="submit" disabled={!name.trim()}>Add</Button>
        <Button size="sm" variant="ghost" type="button" onClick={() => setOpen(false)}>Cancel</Button>
      </span>
    </form>
  );
}
