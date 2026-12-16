// @mentions in a comment composer (v27, the ticket's comment dock; register
// rows A-137 to A-140, C-123 and C-124; ruling 4 of 2026-12-02, whose
// not-added case is superseded by T-968 / TH-364: see C40, "Sending to an
// agent", explicit membership actions).
//
// - Typing @ (or pressing the @ button) opens a list of the project's linked
//   agents, filtered by what follows the @; Enter or Tab picks, Escape closes.
// - A picked name is written into the draft as "@name". Every known agent's
//   @mention is drawn as that agent's chip INSIDE the field (T-981: a mirror
//   layer over the field, which keeps the plain text that is saved and sent).
//   The owner's chip LEADS the field (Owner 12-10). There is no recipient picker.
// - Owner's rule (12-10): a comment goes ONLY to the agents it @mentions, plus the
//   owner. A mention never adds anyone to the thread for later comments. One
//   tokenizer (`mentionSpans`) decides what is a mention, for the chip, the route
//   and the saved text alike.
// - A mention that will not notify says why under the field (Save only, still
//   being read).
//
// Who is sent to stays the panel's decision (`recipientDecision`), read from the
// draft's own text with this file's tokenizer.
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { AtSign, Crown } from "lucide-react";
import { Button, Identicon, Popover, PopoverAnchor, PopoverContent } from "@/ui/design/primitives";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import "./comment-threads.css";

/** One person or agent that can be mentioned. */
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
  /** Which picker section this target belongs to ("In this project" vs "Everyone on Nexus"). */
  section?: "project" | "nexus";
  /** Whether this Nexus member is a human or an agent. */
  memberKind?: "agent" | "human";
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
  /** The subject's owner (Owner 12-10): every comment goes to them; their chip leads the field. */
  owner?: MentionCandidate | null;
  /** The owner chip's hover text. */
  ownerTitle?: string;
};

/** The owner chip's hover text in a review box (the mock-up's words). */
export const MENTION_OWNER_FILE = "This file's owner: every note goes to them. Type @ to send it to someone else as well.";
/** The owner chip's hover text in a comment thread. */
export const MENTION_OWNER_THREAD = "The owner: every comment goes to them. Type @ to send it to someone else as well.";

/** The control with the candidate labelled `label` (the owner) as its owner, when it is one. */
export function withMentionOwner(
  control: CommentMentionControl | null | undefined,
  label: string | null | undefined,
  title: string = MENTION_OWNER_FILE,
): CommentMentionControl | null {
  if (!control) return null;
  const key = label?.trim().toLowerCase();
  const owner = key ? control.candidates.find((candidate) => candidate.label.toLowerCase() === key) : undefined;
  return owner ? { ...control, owner, ownerTitle: title } : control;
}

/** What a chip says when a mention does not notify (kept, nobody notified, said so). */
export const MENTION_SAVE_ONLY = "Save only: the mention is kept, nobody is notified";
export const MENTION_PENDING = "Who this comment goes to is still being read";
/** Said under the field when a mention will not notify, so what a mention does is never hidden. */
export const MENTION_SEND_TO_ONLY = "A comment goes to the agents it mentions, plus the owner.";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * THE mention tokenizer's rules (H2: one rule set for the chip, the route and the saved
 * text): "@" at the start or after a space or an opening bracket or quote ("(@ray)"),
 * the name matched case-insensitively ("@RAY"), and not followed by more name: the
 * dotted name in @bravo.ops@agent-box is not @bravo, and an email is never a mention. A
 * final period, with no name characters after it, is sentence punctuation.
 */
export const MENTION_START = "(^|[\\s(\\[{<\"'`])";
export const MENTION_END = "(?![\\w@-]|\\.+[\\w@-])";

const MENTION_QUERY = new RegExp(`${MENTION_START}@([^\\s@]*)$`);

/** Offer completion wherever the shared tokenizer accepts a mention. */
export function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const match = MENTION_QUERY.exec(text.slice(0, caret));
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

/** True when the text mentions `label` as a whole name (the shared tokenizer). */
export function isMentioned(text: string, label: string): boolean {
  return mentionSpans(text, [{ key: label, label, seed: label, pm: false, projectId: null }]).length > 0;
}

/** The candidates the text mentions (the shared tokenizer), in candidate order. */
export function mentionedIn(text: string, candidates: readonly MentionCandidate[]): MentionCandidate[] {
  const keys = new Set(mentionSpans(text, candidates).map((span) => span.candidate.key));
  return candidates.filter((candidate) => keys.has(candidate.key));
}

/**
 * Owner 12-10: the owner leads the saved text ("@triage I need this to change"), so the
 * comment itself says who it goes to. Text that already mentions the owner keeps them
 * where they were written.
 */
export function withOwnerLead(text: string, owner: { label: string } | null | undefined): string {
  if (!owner?.label || !text.trim() || isMentioned(text, owner.label)) return text;
  return `@${owner.label} ${text}`;
}

/** Where each known agent's @mention sits in `text` (`at` is the "@"), in text order. */
export function mentionSpans(
  text: string,
  candidates: readonly MentionCandidate[],
): { at: number; end: number; candidate: MentionCandidate }[] {
  const labels = [...new Set(candidates.map((candidate) => candidate.label))].sort((a, b) => b.length - a.length);
  if (!labels.length || !text.includes("@")) return [];
  const byLabel = new Map(candidates.map((candidate) => [candidate.label.toLowerCase(), candidate]));
  const re = new RegExp(`${MENTION_START}@(${labels.map(escapeRegExp).join("|")})${MENTION_END}`, "gi");
  const spans: { at: number; end: number; candidate: MentionCandidate }[] = [];
  for (const match of text.matchAll(re)) {
    const at = (match.index ?? 0) + (match[1] ?? "").length;
    const candidate = byLabel.get((match[2] ?? "").toLowerCase());
    if (candidate) spans.push({ at, end: at + 1 + (match[2] ?? "").length, candidate });
  }
  return spans;
}

/**
 * The agent chip for one mention. `inline`: inside running text (a saved note, r1.1): it
 * takes the text's size and line. `ink`: the same inline chip in a field's mirror, drawn
 * over the field's own "@name" characters so it takes exactly their width (the avatar sits
 * on the "@", the chip's edge is a shadow). Neither: a standalone chip (the owner's
 * leading chip, with its hover text).
 */
export function MentionChip({ candidate, mode = "inline", ownerTitle, lead = false }: {
  candidate: MentionCandidate;
  mode?: "inline" | "ink" | "chip";
  /** Set for the owner's chip: its hover text. */
  ownerTitle?: string;
  /** The owner's chip drawn ahead of the field's text (the field is indented for it). */
  lead?: boolean;
}) {
  return (
    <span
      className="lens-comments-mention-chip"
      data-mention={candidate.label}
      data-inline={mode === "chip" ? undefined : "true"}
      data-ink={mode === "ink" ? "true" : undefined}
      data-owner={ownerTitle !== undefined ? "true" : undefined}
      data-lead={lead ? "true" : undefined}
      title={ownerTitle}
    >
      {mode === "ink" ? (
        <span className="lens-comments-mention-at">@<Identicon seed={candidate.seed} className="lens-comments-avatar" /></span>
      ) : <Identicon seed={candidate.seed} className="lens-comments-avatar" />}
      <span>{mode === "ink" ? candidate.label : `@${candidate.label}`}</span>
    </span>
  );
}

function mentionParts(
  text: string,
  candidates: readonly MentionCandidate[],
  mode: "inline" | "ink",
  owner?: { key: string; title: string } | null,
): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const { at, end, candidate } of mentionSpans(text, candidates)) {
    if (at > last) parts.push(text.slice(last, at));
    const ownerTitle = owner && candidate.key === owner.key ? { ownerTitle: owner.title } : {};
    parts.push(<MentionChip key={`${at}-${candidate.key}`} candidate={candidate} mode={mode} {...ownerTitle} />);
    last = end;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/**
 * T-981: saved text with every @mention of a known agent shown as that agent's chip.
 * Unknown or qualified names stay plain text.
 */
export function MentionText({ text, candidates }: { text: string; candidates: readonly MentionCandidate[] }) {
  return <>{mentionParts(text, candidates, "inline")}</>;
}

// The field's text metrics the mirror copies, so each character sits where the field draws it.
const MIRRORED = [
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant", "letterSpacing", "lineHeight",
  "textTransform", "wordSpacing", "textIndent", "textAlign", "tabSize", "whiteSpace", "overflowWrap", "wordBreak",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "boxSizing",
] as const;

/**
 * T-981: the field's text drawn again over it, with every known @mention as the agent
 * chip and the owner's chip LEADING (Owner 12-10; the field's first line is indented by
 * the chip's width, so every character still sits where the field draws it). The field
 * keeps its text (it is what is saved and sent) but draws it transparent while this layer
 * shows. The layer never scrolls itself: its content is moved by exactly the field's
 * scroll offset (a scrolled layer clamps to its own range, 1 px short at the bottom).
 */
function MentionInk({ fieldRef, value, candidates, owner, ownerTitle }: {
  fieldRef: RefObject<MentionFieldElement | null>;
  value: string;
  candidates: readonly MentionCandidate[];
  owner: MentionCandidate | null;
  ownerTitle?: string;
}) {
  const ink = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const lead = useRef<HTMLSpanElement>(null);
  const spans = mentionSpans(value, candidates);
  const title = ownerTitle ?? MENTION_OWNER_THREAD;
  const leading = owner && value.trim() && !spans.some((span) => span.candidate.key === owner.key) ? owner : null;
  const on = spans.length > 0 || leading !== null;
  useLayoutEffect(() => {
    const field = fieldRef.current;
    const layer = ink.current;
    if (!field) return;
    if (!on || !layer) {
      field.removeAttribute("data-mention-ink");
      field.style.removeProperty("text-indent");
      return;
    }
    field.setAttribute("data-mention-ink", "true");
    // Room for the leading owner chip on the field's first line (the mirror copies it).
    const chip = lead.current;
    if (chip) {
      const gap = parseFloat(getComputedStyle(chip).marginInlineEnd || "0") || 0;
      field.style.textIndent = `${chip.offsetWidth + gap}px`;
    } else field.style.removeProperty("text-indent");
    const style = getComputedStyle(field);
    for (const prop of MIRRORED) layer.style[prop] = style[prop];
    // A one-line input never wraps.
    if (field instanceof HTMLInputElement) layer.style.whiteSpace = "pre";
    const follow = () => {
      if (content.current) content.current.style.transform = `translate(${-field.scrollLeft}px, ${-field.scrollTop}px)`;
    };
    follow();
    field.addEventListener("scroll", follow);
    return () => {
      field.removeEventListener("scroll", follow);
      field.removeAttribute("data-mention-ink");
      field.style.removeProperty("text-indent");
    };
  }, [fieldRef, on, value, leading]);
  if (!on) return null;
  return (
    <div ref={ink} className="lens-comments-mention-ink" aria-hidden="true">
      <div ref={content} className="lens-comments-mention-ink-content">
        {leading ? (
          <span ref={lead} className="lens-comments-mention-lead">
            <MentionChip candidate={leading} mode="chip" ownerTitle={title} lead />
          </span>
        ) : null}
        {mentionParts(value, candidates, "ink", owner ? { key: owner.key, title } : null)}
        {/* The last line of a field that ends in a line break keeps its height. */}
        {value.endsWith("\n") ? "\u200b" : null}
      </div>
    </div>
  );
}

export function mentionMatches(candidates: readonly MentionCandidate[], query: string): MentionCandidate[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...candidates];
  const scoreAndFilter = (items: readonly MentionCandidate[]) => {
    const prefix: MentionCandidate[] = [];
    const contains: MentionCandidate[] = [];
    for (const candidate of items) {
      const lower = candidate.label.toLowerCase();
      if (lower.startsWith(q)) prefix.push(candidate);
      else if (lower.includes(q)) contains.push(candidate);
    }
    return [...prefix, ...contains];
  };
  const hasSections = candidates.some((candidate) => candidate.section !== undefined);
  if (!hasSections) return scoreAndFilter(candidates);
  const project = candidates.filter((candidate) => candidate.section === "project");
  const nexus = candidates.filter((candidate) => candidate.section !== "project");
  return [...scoreAndFilter(project), ...scoreAndFilter(nexus)];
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
  // T-981: the field sits in a holder with its mirror, so each mention is the chip inside it.
  const list = (anchor: ReactNode) => (
    <Popover open={open} onOpenChange={(next) => { if (!next) setAt(null); }}>
      <PopoverAnchor asChild>
        <span className="lens-comments-mention-field">
          {anchor}
          {control ? (
            <MentionInk
              fieldRef={fieldRef}
              value={value}
              candidates={candidates}
              owner={control.owner ?? null}
              {...(control.ownerTitle ? { ownerTitle: control.ownerTitle } : {})}
            />
          ) : null}
        </span>
      </PopoverAnchor>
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
          {hits.length ? (() => {
            const renderOption = (candidate: MentionCandidate) => {
              const selected = candidate === activeHit;
              const sub = candidate.note ?? (candidate.memberKind === "human" ? "Human" : null);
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
                  {sub ? <span className="lens-comments-mention-sub">{sub}</span> : null}
                </div>
              );
            };
            const hasSections = candidates.some((candidate) => candidate.section !== undefined);
            if (!hasSections) return hits.map(renderOption);
            const projectHits = hits.filter((candidate) => candidate.section === "project");
            const nexusHits = hits.filter((candidate) => candidate.section !== "project");
            return (
              <>
                {projectHits.length ? (
                  <div role="group" aria-label="In this project">
                    <div className="lens-comments-mention-section" role="presentation">In this project</div>
                    {projectHits.map(renderOption)}
                  </div>
                ) : null}
                {nexusHits.length ? (
                  <div role="group" aria-label="Everyone on Nexus">
                    <div className="lens-comments-mention-section" role="presentation">Everyone on Nexus</div>
                    {nexusHits.map(renderOption)}
                  </div>
                ) : null}
              </>
            );
          })() : <p className="lens-comments-mention-empty">No matching people or agents on Nexus</p>}
        </div>
      </PopoverContent>
    </Popover>
  );

  const mentioned = control ? mentionedIn(value, candidates) : [];
  const rawReaches = mentioned.map((candidate) => ({ candidate, reach: control!.reachOf(candidate.key) }));
  // T-978 defensive dedupe: never count the same @name twice if a caller supplies duplicate
  // labels (preferring a notified identity).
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
  // T-981: the chips are inside the field; only a mention that will NOT notify is said under
  // it (why), so what a mention does is never hidden.
  const status = reaches.some(({ reach }) => !reach.notified) ? (
    <p className="lens-comments-mention-hint" title={MENTION_SEND_TO_ONLY} role="status">
      {mentionSummary(reaches, notified)}
    </p>
  ) : null;

  return { fieldProps, handleChange, handleKeyDown, openFromButton, button, list, status };
}

/** One line under the field: who will be notified, and who is kept without notifying. */
function mentionSummary(
  reaches: readonly { candidate: MentionCandidate; reach: MentionReach }[],
  notified: readonly string[],
): string {
  const kept = reaches.filter(({ reach }) => !reach.notified);
  if (!kept.length) return "will be notified";
  const reasons = new Set(kept.map(({ reach }) => reach.reason ?? MENTION_PENDING));
  const why = reasons.size === 1 ? [...reasons][0]! : "Mentions are kept; only who this comment goes to is notified";
  return notified.length ? `${notified.join(", ")} will be notified · ${why}` : why;
}
