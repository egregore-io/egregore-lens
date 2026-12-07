// @mentions in a comment composer (v27, the ticket's comment dock; register
// rows A-137 to A-140, C-123 and C-124; ruling 4 of 2026-12-02, whose
// not-added case is superseded by T-968 / TH-364: see C40, "Sending to an
// agent", explicit membership actions).
//
// - Typing @ (or pressing the @ button) opens a list of the project's linked
//   agents, filtered by what follows the @; Enter or Tab picks, Escape closes.
// - A picked name is written into the draft as "@name" and shown as a chip
//   above the field. Picking also adds that agent to this comment's Send to;
//   a linked agent not on the thread joins it only on the labeled Send
//   ("Add <name> to thread and send ...", T-968, TH-364), so the thread's
//   later comments reach them. Typing a name without picking it, Save only,
//   or a link unknown or gone at Send adds nobody.
// - A chip says whether this comment will notify them. With Save only the
//   mention is kept in the text, nobody is notified, and the chip says so.
//
// Who is sent to stays the panel's decision (`recipientDecision`); this file
// only edits the draft and asks the panel to add or drop one pick.
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { AtSign, Crown, X } from "lucide-react";
import { Button, Identicon, Popover, PopoverAnchor, PopoverContent } from "@/ui/design/primitives";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import { PeekFor } from "@/ui/features/references/chips/kindChips";
import "./comment-threads.css";

/** One agent that can be mentioned: one linked project agent. */
export type MentionCandidate = {
  /** The runtime link id (the panel's pick key). */
  key: string;
  label: string;
  /** The avatar seed (the exact target id). */
  seed: string;
  /** The project manager is marked in the list. */
  pm: boolean;
  /** The project whose agents know this name (for the chip's peek). */
  projectId: string | null;
  /** Why picking this agent does not add them to Send to, if it does not (shown in the list). */
  note?: string | null;
};

/** What this comment does for a mentioned agent. */
export type MentionReach = { notified: boolean; reason: string | null };

export type CommentMentionControl = {
  /** The project manager first, then the project's other linked agents. */
  candidates: readonly MentionCandidate[];
  /** For a mentioned agent: will this comment notify them, and if not, why. */
  reachOf(key: string): MentionReach;
  /** A name was picked from the list: add them to this comment's Send to. */
  onPick(key: string): void;
  /** A chip was removed: drop them from Send to if a mention put them there. */
  onRemove(key: string): void;
};

/** What a chip says when a mention does not notify (kept, nobody notified, said so). */
export const MENTION_SAVE_ONLY = "Save only: the mention is kept, nobody is notified";
export const MENTION_NOT_ON_THREAD = "Not on this thread: the mention is kept, not notified";
export const MENTION_NOT_IN_SEND_TO = "Not in Send to: the mention is kept, not notified";
export const MENTION_PENDING = "Who this comment goes to is still being read";
/** Said once under the chips, so what a mention does is never hidden. */
export const MENTION_SEND_TO_ONLY = "A mention adds the agent to Send to for this comment, and to the thread when they are not on it.";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The dotted name in @bravo.ops@agent-box is not a match for @bravo.
// A final period, with no name characters after it, is sentence punctuation.
const MENTION_END = "(?![\\w@-]|\\.+[\\w@-])";
const mentionPattern = (label: string, remove = false) =>
  new RegExp(`(^|\\s)@${escapeRegExp(label)}${MENTION_END}${remove ? " ?" : ""}`, remove ? "g" : "");

/** The @query the caret is in, if any: "@" at the start or after a space, then no space. */
export function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const match = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[2] ?? "";
  return { start: caret - query.length - 1, query };
}

/** Replace the @query from `start` to `caret` with "@label ". */
export function insertMention(text: string, start: number, caret: number, label: string): { text: string; caret: number } {
  const insert = `@${label} `;
  const after = text.slice(caret);
  const next = text.slice(0, start) + insert + (after.startsWith(" ") ? after.slice(1) : after);
  return { text: next, caret: start + insert.length };
}

/** True when the draft still mentions `label` ("@label" as a whole name). */
export function isMentioned(text: string, label: string): boolean {
  return text.includes("@") && mentionPattern(label).test(text);
}

/** The candidates the draft mentions by name, in candidate order. */
export function mentionedIn(text: string, candidates: readonly MentionCandidate[]): MentionCandidate[] {
  if (!text.includes("@")) return [];
  return candidates.filter((candidate) => mentionPattern(candidate.label).test(text));
}

/** The draft without "@label" (and the space after it). */
export function withoutMention(text: string, label: string): string {
  return text.replace(mentionPattern(label, true), "$1");
}

export function mentionMatches(candidates: readonly MentionCandidate[], query: string): MentionCandidate[] {
  const q = query.toLowerCase();
  return candidates.filter((candidate) => candidate.label.toLowerCase().startsWith(q));
}

type AtState = { start: number; query: string; active: number };

/**
 * The mention behaviour of one composer field. Returns the field's handlers
 * (to merge with its own), the @ button, the list and the chips.
 */
export type MentionFieldElement = HTMLInputElement | HTMLTextAreaElement;

export function useCommentMentions({
  control,
  value,
  onChange,
  fieldRef,
  disabled = false,
}: {
  control: CommentMentionControl | null | undefined;
  value: string;
  onChange: (text: string) => void;
  fieldRef: RefObject<MentionFieldElement | null>;
  disabled?: boolean;
}) {
  const isDisabled = Boolean(disabled);
  const [at, setAt] = useState<AtState | null>(null);
  const listId = useId();
  const latest = useRef({ value, at });
  latest.current = { value, at };
  const candidates = control?.candidates ?? [];
  const hits = at ? mentionMatches(candidates, at.query) : [];
  const open = Boolean(!isDisabled && control && at);

  // A list for a draft that moved on (sent, cleared) or became disabled closes.
  useEffect(() => {
    if (isDisabled || (at && !value.includes("@"))) setAt(null);
  }, [at, isDisabled, value]);

  const caretAfter = useCallback((caret: number) => {
    const run = () => {
      const field = fieldRef.current;
      if (!field) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(caret, caret);
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else run();
  }, [fieldRef]);

  const sync = useCallback((text: string, caret: number | null) => {
    if (isDisabled || !control || caret === null) {
      setAt(null);
      return;
    }
    const found = mentionQueryAt(text, caret);
    setAt((current) => (found ? { ...found, active: current && current.start === found.start ? current.active : 0 } : null));
  }, [control, isDisabled]);

  const pick = useCallback((candidate: MentionCandidate) => {
    const current = latest.current.at;
    if (isDisabled || !control || !current) return;
    const field = fieldRef.current;
    const text = latest.current.value;
    const caret = field?.selectionStart ?? current.start + 1 + current.query.length;
    const next = insertMention(text, current.start, Math.max(caret, current.start + 1), candidate.label);
    setAt(null);
    onChange(next.text);
    control.onPick(candidate.key);
    caretAfter(next.caret);
  }, [caretAfter, control, fieldRef, isDisabled, onChange]);

  const handleChange = (event: ChangeEvent<MentionFieldElement>) => {
    if (isDisabled) return;
    sync(event.target.value, event.target.selectionStart);
  };

  /** True when the key was the list's (the field must not act on it). */
  const handleKeyDown = (event: KeyboardEvent<MentionFieldElement>): boolean => {
    if (isDisabled || !open || !at || isImeComposing(event)) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setAt(null);
      return true;
    }
    if (!hits.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setAt({ ...at, active: (at.active + step + hits.length) % hits.length });
      return true;
    }
    if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      pick(hits[Math.min(at.active, hits.length - 1)]!);
      return true;
    }
    return false;
  };

  const handleKeyUp = (event: KeyboardEvent<MentionFieldElement>) => {
    if (isDisabled || !control) return;
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      sync(event.currentTarget.value, event.currentTarget.selectionStart);
    }
  };

  /** The @ button: write an "@" at the caret and open the list. */
  const openFromButton = () => {
    if (isDisabled || !control) return;
    const field = fieldRef.current;
    const text = latest.current.value;
    const caret = field?.selectionStart ?? text.length;
    const lead = caret > 0 && !/\s/.test(text[caret - 1] ?? "") ? " " : "";
    const next = text.slice(0, caret) + lead + "@" + text.slice(caret);
    const start = caret + lead.length;
    onChange(next);
    setAt({ start, query: "", active: 0 });
    caretAfter(start + 1);
  };

  const remove = (candidate: MentionCandidate) => {
    if (isDisabled || !control) return;
    onChange(withoutMention(latest.current.value, candidate.label));
    control.onRemove(candidate.key);
  };

  const activeHit = open && hits.length ? hits[Math.min(at!.active, hits.length - 1)] : null;
  const optionId = (key: string) => `${listId}-${key.replace(/[^\w-]/g, "_")}`;

  const fieldProps = control ? {
    "aria-autocomplete": "list" as const,
    "aria-expanded": open,
    "aria-controls": open ? listId : undefined,
    "aria-activedescendant": activeHit ? optionId(activeHit.key) : undefined,
    onKeyUp: handleKeyUp,
    onBlur: () => setAt(null),
  } : {};

  const button = control ? (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="lens-comments-mention-button"
      aria-label="Mention an agent"
      title="Mention an agent · type @"
      aria-haspopup="listbox"
      disabled={isDisabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={openFromButton}
    >
      <AtSign aria-hidden="true" className="lens-comments-mark-icon" />
    </Button>
  ) : null;

  // Always the same tree around the field, with or without anyone to mention:
  // the field is never remounted (and its text and focus lost) when the
  // project's agents arrive.
  const list = (anchor: ReactNode) => (
    <Popover open={open} onOpenChange={(next) => { if (!next) setAt(null); }}>
      <PopoverAnchor asChild>{anchor}</PopoverAnchor>
      <PopoverContent
        side="top"
        align="start"
        className="lens-comments-mention-pop"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (fieldRef.current && event.target instanceof Node && fieldRef.current.contains(event.target)) event.preventDefault();
        }}
      >
        <div className="lens-comments-mention-head" role="presentation">
          {at?.query ? `Mention · “${at.query}”` : "Mention"}
        </div>
        <div id={listId} role="listbox" aria-label="Mention an agent" className="lens-comments-mention-list">
          {hits.length ? hits.map((candidate) => {
            const selected = candidate === activeHit;
            return (
              <div
                key={candidate.key}
                id={optionId(candidate.key)}
                role="option"
                aria-selected={selected}
                className="lens-comments-mention-option"
                data-selected={selected || undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(candidate)}
              >
                <Identicon seed={candidate.seed} className="lens-comments-avatar" />
                <span className="lens-comments-mention-name">{candidate.label}</span>
                {candidate.pm ? (
                  <span role="img" aria-label="Project manager" title="Project manager" className="lens-comments-target-pm">
                    <Crown aria-hidden="true" className="lens-comments-mark-icon" />
                  </span>
                ) : null}
                {candidate.note ? <span className="lens-comments-mention-sub">{candidate.note}</span> : null}
              </div>
            );
          }) : <p className="lens-comments-mention-empty">No linked agent matches</p>}
        </div>
      </PopoverContent>
    </Popover>
  );

  const mentioned = control ? mentionedIn(value, candidates) : [];
  const rawReaches = mentioned.map((candidate) => ({ candidate, reach: control!.reachOf(candidate.key) }));
  // T-978 defensive dedupe: never render two chips for the same @name if a
  // caller supplies duplicate labels (preferring a notified identity).
  const reaches: Array<{ candidate: MentionCandidate; reach: MentionReach }> = [];
  const reachIndexByLabel = new Map<string, number>();
  for (const entry of rawReaches) {
    const labelKey = entry.candidate.label.trim().toLowerCase();
    const existingIndex = reachIndexByLabel.get(labelKey);
    if (existingIndex === undefined) {
      reachIndexByLabel.set(labelKey, reaches.length);
      reaches.push(entry);
    } else if (entry.reach.notified && !reaches[existingIndex]!.reach.notified) {
      reaches[existingIndex] = entry;
    }
  }
  const notified = reaches.filter(({ reach }) => reach.notified).map(({ candidate }) => candidate.label);
  const chips = reaches.length ? (
    <div className="lens-comments-mentions" role="group" aria-label="Mentions">
      {reaches.map(({ candidate, reach }) => {
        const role = reach.notified ? "Will be notified" : reach.reason ?? MENTION_NOT_IN_SEND_TO;
        return (
          <PeekFor key={candidate.key} anchor="inline" person={{ name: candidate.label, role, projectId: candidate.projectId }}>
            <span className="lens-comments-mention-chip" data-notified={reach.notified ? "true" : "false"} title={role}>
              <Identicon seed={candidate.seed} className="lens-comments-avatar" />
              <span>@{candidate.label}</span>
              <button
                type="button"
                className="lens-comments-mention-remove"
                aria-label={`Remove mention of ${candidate.label}`}
                title={`Remove mention of ${candidate.label}`}
                disabled={isDisabled}
                onClick={() => remove(candidate)}
              >
                <X aria-hidden="true" className="lens-comments-mark-icon" />
              </button>
            </span>
          </PeekFor>
        );
      })}
      <span className="lens-comments-mention-hint" title={MENTION_SEND_TO_ONLY} role="status">
        {mentionSummary(reaches, notified)}
      </span>
    </div>
  ) : null;

  return { fieldProps, handleChange, handleKeyDown, button, list, chips };
}

/** One line under the chips: who will be notified, and who is kept without notifying. */
function mentionSummary(
  reaches: readonly { candidate: MentionCandidate; reach: MentionReach }[],
  notified: readonly string[],
): string {
  const kept = reaches.filter(({ reach }) => !reach.notified);
  if (!kept.length) return "will be notified";
  const reasons = new Set(kept.map(({ reach }) => reach.reason ?? MENTION_NOT_IN_SEND_TO));
  const why = reasons.size === 1 ? [...reasons][0]! : "Mentions are kept; only Send to is notified";
  return notified.length ? `${notified.join(", ")} will be notified · ${why}` : why;
}
