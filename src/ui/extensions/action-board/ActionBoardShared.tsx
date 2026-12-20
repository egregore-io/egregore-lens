import { useEffect, useState, type ReactNode } from "react";
import { CheckCircle2, CircleAlert, RotateCcw, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Select, StatusRingGlyph } from "@/ui/design/primitives";
import { FormField } from "@/ui/design/patterns";
import { PeekFor } from "@/ui/extensions/host";
import { STATUS_LABEL, statusLabel, type ActionItem, type ActionPriority, type ActionStatus } from "./actionBoardModel";
import {
  builtInColumns,
  boardIntentCurrent,
  captureBoardIntent,
  columnOf,
  columnsFor,
  itemKind,
  useActionColumnsRevision,
  type ActionColumnKind,
  type BoardIntent,
} from "./actionBoardColumns";

import { boardTags } from "./actionBoardListModel";
import { canPlan } from "./manualMove";

export function TicketTags({ item }: { item: ActionItem }) {
  const tags = boardTags(item);
  return <span className="lens-board-ticket-tags" title={tags.join(", ")}>
    {tags.map(tag => <span key={tag}>{tag}</span>)}
  </span>;
}

type FieldProps = {
  children: ReactNode;
  label: string;
};

export function Field(props: FieldProps) {
  const { children, label } = props;
  return (
    <FormField
      className="lens-board-field-wrap"
      label={label}
      labelClassName="lens-board-field-label"
    >
      {children}
    </FormField>
  );
}

export function SelectField<T extends string>({
  label,
  onChange,
  options,
  value,
}: {
  label: string;
  onChange: (value: T) => void;
  options: Record<T, string>;
  value: T;
}) {
  return (
    <Field label={label}>
      <Select
        className="lens-board-control"
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {Object.entries(options).map(([optionValue, labelText]) => (
          <option key={optionValue} value={optionValue}>
            {labelText as string}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/**
 * A display alias (`T-<n>`, `TR-<n>`) that copies itself. Inside a clickable
 * row it never opens the row.
 */
export function CopyAlias({
  alias,
  what,
  className,
}: {
  alias: string;
  what: string;
  className?: string;
}) {
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const handle = window.setTimeout(() => setCopied(null), 1500);
    return () => window.clearTimeout(handle);
  }, [copied]);
  const control = (
    <button
      type="button"
      className={cn("lens-board-alias", className)}
      data-copied={copied ?? undefined}
      title={copied === "copied" ? `Copied ${alias}` : copied === "failed" ? "Copy failed" : `Copy ${alias}`}
      aria-label={`Copy ${what} alias ${alias}`}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
        if (!clipboard?.writeText) {
          setCopied("failed");
          return;
        }
        clipboard.writeText(alias).then(
          () => setCopied("copied"),
          () => setCopied("failed"),
        );
      }}
    >
      {alias}
    </button>
  );
  // The ticket is already visible here. Its ID only copies the reference.
  if (/^D-[1-9]\d*$/.test(alias)) return <PeekFor decision={alias}>{control}</PeekFor>;
  return control;
}

/** The column header supplies the visible label for a card's status. */
/**
 * The stage a ring or dot paints: the column's KIND (C37). A built-in id keeps
 * its own stage (Backlog's ring, say) only while its column still has the
 * built-in's kind: a "done" column re-kinded review never draws the check.
 */
export function statusStage(status: ActionStatus, scope = ""): string {
  const kind = itemKind({ status, egregoreProjectId: scope });
  if (status in STATUS_LABEL && BUILT_IN_KIND.get(status) === kind) return status;
  return KIND_STAGE[kind];
}

/** Each built-in column's own kind (its id's meaning while not re-kinded). */
const BUILT_IN_KIND = new Map(builtInColumns("").columns.map((column) => [column.id, column.kind]));

const KIND_STAGE: Record<ActionColumnKind, string> = {
  not_started: "todo",
  active: "in_progress",
  waiting: "blocked",
  review: "in_review",
  done: "done",
  dropped: "cancelled",
};

export type TicketLifecycleChoice = {
  closed: boolean;
  run: () => void;
};

export function TicketLifecycleMenuItem({ closed, run, disabled }: TicketLifecycleChoice & { disabled?: boolean }) {
  const Icon = closed ? RotateCcw : CheckCircle2;
  return (
    <DropdownMenuItem disabled={disabled} onSelect={run}>
      <Icon aria-hidden="true" className="lens-abl-i" />
      {closed ? "Reopen" : "Close…"}
    </DropdownMenuItem>
  );
}

/** The status menu offers the ticket's own board's columns (its scope's), in board order. */
export function ActionStatusChip({ status, scope = "", target = "", cardTitle, disabled, onChange, onMoveToIdeas, lifecycle, ring = false }: {
  /** The open task's meta line: the status ring (the task card mock-up) in place of the dot. */
  ring?: boolean;
  lifecycle?: TicketLifecycleChoice;
  status: ActionStatus;
  /** The ticket's project id ("" for none): whose columns to offer. */
  scope?: string;
  /** The ticket's id: what the menu's intent names. */
  target?: string;
  cardTitle?: string;
  disabled?: boolean;
  /**
   * The chosen column, with the intent taken when THIS menu opened (its
   * visit, project and ticket): held through rerenders, never rebuilt from
   * later props, so a pick after a runtime switch or a project move is
   * refused by the dispatch, not sent to the new owner.
   */
  onChange: (status: ActionStatus, opened: BoardIntent) => void;
  /**
   * Move to Ideas (ruling 3: off the board and out of every count), offered
   * after the columns, with the same opening intent. Absent: not offered.
   */
  onMoveToIdeas?: ((opened: BoardIntent) => void) | null;
}) {
  useActionColumnsRevision();
  // The opening intent of the menu that is open now (one per open instance).
  const [opened, setOpened] = useState<(BoardIntent & { status: ActionStatus }) | null>(null);
  const label = statusLabel(status, { egregoreProjectId: scope });
  const name = cardTitle ? `Change status of ${cardTitle}: ${label}` : `Change status: ${label}`;
  const column = columnOf({ status, egregoreProjectId: scope });
  // The columns offered are the ones of the board the menu was opened on.
  const offered = opened ? opened.scope : scope;
  const options = columnsFor(offered).columns;
  // Detail menus offer real commands, never a raw write to a workflow column.
  const choices = lifecycle ? options.filter(next => canPlan(status, next.id, offered)) : options;
  const current = () => opened && opened.status === status && opened.target === target &&
    boardIntentCurrent(opened, scope) && !disabled;
  return (
    <DropdownMenu onOpenChange={(open) => setOpened(open ? { ...captureBoardIntent(scope, target), status } : null)}>
      <DropdownMenuTrigger asChild>
        <button type="button" className="lens-board-status-chip" disabled={disabled} aria-label={name} title={name}>
          {ring ? <StatusRing status={status} scope={scope} /> : (
            <span className="lens-project-action-dot" data-stage={statusStage(status, scope)} data-colour={column?.colour || undefined} aria-hidden="true" />
          )}
          {!cardTitle && label}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {choices.map((next) => (
          <DropdownMenuItem
            key={next.id}
            disabled={!canPlan(status, next.id, offered)}
            onSelect={() => onChange(next.id, opened ?? captureBoardIntent(scope, target))}
          >
            {next.name}
          </DropdownMenuItem>
        ))}
        {lifecycle && (
          <TicketLifecycleMenuItem closed={lifecycle.closed} disabled={!current()}
            run={() => { if (current()) lifecycle.run(); }} />
        )}
        {onMoveToIdeas ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              title="Takes it off the board and out of every count"
              onSelect={() => onMoveToIdeas(opened ?? captureBoardIntent(scope, target))}
            >
              <Sparkles aria-hidden="true" className="lens-abl-i" />
              Move to Ideas
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A status as a read-only chip: the status menu's face (ring, colour and the
 * column's name) without its menu. Activity draws a status change as two (T-1665).
 */
export function StatusBadge({ status, scope = "" }: { status: ActionStatus; scope?: string }) {
  useActionColumnsRevision();
  return (
    <span className="lens-board-status-chip" data-static="" data-status={status}>
      <StatusRing status={status} scope={scope} />
      {statusLabel(status, { egregoreProjectId: scope })}
    </span>
  );
}

export function statusTone(
  status: ActionStatus,
  scope = "",
): "default" | "amber" | "blue" | "green" {
  const kind = itemKind({ status, egregoreProjectId: scope });
  if (kind === "active") return "blue";
  if (kind === "review" || kind === "waiting") return "amber";
  if (kind === "done") return "green";
  return "default";
}

export function statusDotClass(status: ActionStatus, scope = "") {
  const kind = itemKind({ status, egregoreProjectId: scope });
  return cn(
    "lens-board-status-dot",
    kind === "active"
      ? "lens-board-status-dot--doing"
      : kind === "review" || kind === "waiting"
        ? "lens-board-status-dot--review"
        : kind === "done"
          ? "lens-board-status-dot--done"
          : "lens-board-status-dot--todo",
  );
}

export function Pill({
  children,
  tone = "default",
}: {
  children: ReactNode;
  tone?: "default" | "amber" | "blue" | "green" | "red";
}) {
  return (
    <span
      className="lens-board-pill"
      data-tone={tone}
    >
      {children}
    </span>
  );
}

// --- Linear-style status + priority glyphs ---------------------------------
// Status is a progress ring (empty -> partial -> filled-with-check); priority
// is a three-bar meter. Both are icon-coded so dense rows stay scannable.

export function StatusRing({ status: id, scope = "" }: { status: ActionStatus; scope?: string }) {
  // A custom column draws the ring of its kind's built-in stage.
  return <StatusRingGlyph stage={statusStage(id, scope)} />;
}

const PRIORITY_BARS = { high: 3, medium: 2, low: 1 };

export function PriorityGlyph({ priority }: { priority: ActionPriority }) {
  if (priority === "none") {
    return <span className="lens-board-priority" data-priority="none" aria-hidden="true" />;
  }
  if (priority === "urgent") {
    return (
      <span className="lens-board-priority lens-board-priority-urgent" data-priority="urgent" aria-hidden="true">
        <CircleAlert size={14} />
      </span>
    );
  }
  const lit = PRIORITY_BARS[priority];
  return (
    <span className="lens-board-priority" data-priority={priority} aria-hidden="true">
      {[1, 2, 3].map((bar) => (
        <span
          key={bar}
          className="lens-board-priority-bar"
          data-lit={bar <= lit ? "true" : "false"}
          data-bar={bar}
        />
      ))}
    </span>
  );
}
