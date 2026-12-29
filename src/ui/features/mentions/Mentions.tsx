// Shared @mention module for Lens core and plugins.
// Provides the single text field (`MentionField`), trigger button (`MentionButton`),
// text display (`MentionDisplay`), tokenizer (`mentionSpans`, `mentionQueryAt`, `insertMention`),
// and hook (`useCommentMentions`) used across text boxes.
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEventHandler,
  type DragEventHandler,
  type FocusEventHandler,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { AtSign, Crown } from "lucide-react";
import { Button, Identicon, Popover, PopoverAnchor, PopoverContent, Textarea } from "@/ui/design/primitives";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import { AuthoredMarkdown } from "@/ui/features/chat/rendering/AuthoredMarkdown";
import { ProjectReferenceScope } from "@/ui/features/references/ReferenceLink";
import { KnownNamesContext } from "@/ui/features/references/ReferenceScope";
import "@/ui/features/comments/comment-threads.css";

/** One person, agent, or plugin-supplied item that can be mentioned. */
export type MentionCandidate = {
  /** The runtime link id (the panel's pick key). */
  key: string;
  label: string;
  /** The durable target id (e.g. agent id `a_...`, or custom item id). */
  seed: string;
  /** The project manager is marked in the list. */
  pm: boolean;
  /** The project whose agents know this name (for the chip's peek). */
  projectId: string | null;
  /** Kind of mentionable item; defaults to `"agent"`. Plugins may supply custom kinds. */
  kind?: string;
  /** Computer/peer name for agents on another machine, or disambiguation subtitle. */
  node?: string | null;
  /** Optional disambiguator shown when two candidates share the same label. */
  disambiguator?: string | null;
  /** Which picker section this target belongs to ("In this project" vs "Everyone on Nexus"). */
  section?: "project" | "nexus";
  /** Whether this Nexus member is a human or an agent. */
  memberKind?: "agent" | "human";
  /** Why picking this agent does not add them to Send to, if it does not (shown in the list). */
  note?: string | null;
};

/** One mention recorded alongside plain stored text so IDs survive renames and same-name collisions. */
export type StoredMention = {
  id: string;
  kind: string;
  label: string;
  start: number;
  end: number;
  node?: string | null;
};

/** Custom mentionable kind supplied by a plugin (e.g. tickets, files, people) without modifying core. */
export type MentionKindProvider = {
  id: string;
  label: string;
  candidates: readonly MentionCandidate[];
};

/** What a mention does for a mentioned agent. */
export type MentionReach = { notified: boolean; reason: string | null };

export type CommentMentionControl = {
  /** The project manager first, then the project's other linked agents. */
  candidates: readonly MentionCandidate[];
  /** For a mentioned agent: will this mention notify them, and if not, why. */
  reachOf(key: string): MentionReach;
  /** The owner chip leads the field when the owner is a recipient. */
  owner?: MentionCandidate | null;
  /** The owner chip's hover text. */
  ownerTitle?: string;
};

/** Shared context carrying the enclosing surface's mention control (replaces ChatMentionsContext). */
export const MentionsContext = createContext<CommentMentionControl | null>(null);

/** Read the enclosing surface's mention control, if any. */
export function useMentionsControl(): CommentMentionControl | null {
  return useContext(MentionsContext);
}

/** The owner chip's hover text in a review box. */
export const MENTION_OWNER_FILE = "This file's owner: every note goes to them. Type @ to send it to someone else as well.";
/** The owner chip's hover text in a comment thread. */
export const MENTION_OWNER_THREAD = "The owner receives this comment. Start a new comment with @ to choose other recipients.";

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
export const MENTION_SEND_TO_ONLY = "Mentions add recipients. A reply also goes to the person you answer.";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

import { mentionSpans, MENTION_START, MENTION_END } from "@/threads/recipients";
export { mentionSpans, MENTION_START, MENTION_END } from "@/threads/recipients";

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
 * The owner leads the saved text ("@manager I need this to change"), so the
 * comment itself says who it goes to. Text that already mentions the owner keeps them
 * where they were written.
 */
export function withOwnerLead(text: string, owner: { label: string } | null | undefined): string {
  if (!owner?.label || !text.trim() || isMentioned(text, owner.label)) return text;
  return `@${owner.label} ${text}`;
}

/**
 * The agent chip for one mention.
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
 * Saved plain text with every @mention of a known agent shown as that agent's chip.
 * Unknown or qualified names stay plain text.
 */
export function MentionText({ text, candidates }: { text: string; candidates: readonly MentionCandidate[] }) {
  return <>{mentionParts(text, candidates, "inline")}</>;
}

/**
 * Apply live display names from `candidates` or `resolveName` to stored text using `mentions`.
 * An agent whose ID still exists shows its current name; an agent that is gone keeps its written label.
 */
export function applyLiveMentionNames(
  text: string,
  mentions: readonly StoredMention[] | null | undefined,
  options?: {
    candidates?: readonly MentionCandidate[];
    resolveName?: (mention: StoredMention) => string | null | undefined;
  },
): string {
  if (!mentions?.length) return text;
  const byId = new Map<string, string>();
  for (const candidate of options?.candidates ?? []) {
    if (candidate.seed) byId.set(candidate.seed, candidate.label);
    if (candidate.key) byId.set(candidate.key, candidate.label);
  }
  const withSpans = [...mentions]
    .filter((m) => m.start >= 0 && m.end <= text.length && m.start < m.end)
    .sort((a, b) => b.start - a.start);
  let out = text;
  for (const m of withSpans) {
    const live = options?.resolveName?.(m) ?? byId.get(m.id);
    if (!live || live === m.label) continue;
    const expected = `@${m.label}`;
    if (out.slice(m.start, m.end).toLowerCase() === expected.toLowerCase()) {
      out = out.slice(0, m.start) + `@${live}` + out.slice(m.end);
    }
  }
  const withoutSpans = mentions.filter((m) => m.start < 0 || m.end < 0);
  for (const m of withoutSpans) {
    const live = options?.resolveName?.(m) ?? byId.get(m.id);
    if (!live || live === m.label) continue;
    const re = new RegExp(`${MENTION_START}@${escapeRegExp(m.label)}${MENTION_END}`, "gi");
    out = out.replace(re, `$1@${live}`);
  }
  return out;
}

/**
 * Unified text display for stored text containing @mentions. Renders Markdown with
 * reference chips scoped to `projectId` and `KnownNamesContext` (so names become chips
 * even when an agent is not linked to the project or there is no project), and resolves
 * live names by ID when `mentions` is supplied.
 */
export function MentionDisplay({
  text,
  projectId,
  mentions,
  candidates,
  resolveName,
  allowBreakTags = true,
  className,
}: {
  text: string;
  projectId?: string | null;
  mentions?: readonly StoredMention[] | null;
  candidates?: readonly MentionCandidate[];
  resolveName?: (mention: StoredMention) => string | null | undefined;
  allowBreakTags?: boolean;
  className?: string;
}) {
  const outerKnown = useContext(KnownNamesContext);
  const renderedText = applyLiveMentionNames(text, mentions, { candidates, resolveName });
  const drawKnown = useCallback(
    (written: string): ReactNode => {
      const name = written.replace(/^@/, "").toLowerCase();
      const candidate = candidates?.find((item) => item.label.toLowerCase() === name);
      if (candidate) return <MentionChip candidate={candidate} />;
      return outerKnown ? outerKnown(written) : null;
    },
    [candidates, outerKnown],
  );
  const body = <AuthoredMarkdown content={renderedText} allowBreakTags={allowBreakTags} />;
  const withKnown = candidates?.length ? (
    <KnownNamesContext.Provider value={drawKnown}>{body}</KnownNamesContext.Provider>
  ) : (
    body
  );
  const scoped = projectId ? (
    <ProjectReferenceScope projectId={projectId}>{withKnown}</ProjectReferenceScope>
  ) : (
    withKnown
  );
  return className ? <div className={className}>{scoped}</div> : scoped;
}

// The field's text metrics the mirror copies, so each character sits where the field draws it.
const MIRRORED = [
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant", "letterSpacing", "lineHeight",
  "textTransform", "wordSpacing", "textIndent", "textAlign", "tabSize", "whiteSpace", "overflowWrap", "wordBreak",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "boxSizing",
] as const;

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
    const chip = lead.current;
    if (chip) {
      const gap = parseFloat(getComputedStyle(chip).marginInlineEnd || "0") || 0;
      field.style.textIndent = `${chip.offsetWidth + gap}px`;
    } else field.style.removeProperty("text-indent");
    const style = getComputedStyle(field);
    for (const prop of MIRRORED) layer.style[prop] = style[prop];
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

export type MentionFieldElement = HTMLInputElement | HTMLTextAreaElement;

export type MentionButtonProps = {
  fieldRef?: RefObject<MentionFieldHandle | null>;
  onOpen?: () => void;
  disabled?: boolean;
  className?: string;
};

/** Standalone @ trigger button that opens the mention list for a paired `MentionField`. */
export function MentionButton({ fieldRef, onOpen, disabled = false, className }: MentionButtonProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className={className ? `lens-comments-mention-button ${className}` : "lens-comments-mention-button"}
      aria-label="Mention an agent"
      title="Mention an agent · type @"
      aria-haspopup="listbox"
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        if (onOpen) onOpen();
        else fieldRef?.current?.openList();
      }}
    >
      <AtSign aria-hidden="true" className="lens-comments-mark-icon" />
    </Button>
  );
}

export function useCommentMentions({
  control,
  value,
  getValue,
  onChange,
  fieldRef,
  disabled = false,
  multiple = true,
  kinds,
  onPickCandidate,
}: {
  control: CommentMentionControl | null | undefined;
  value: string;
  /** Optional live draft reader for callers that narrow `value` while outside an active @ query. */
  getValue?: () => string;
  onChange: (text: string) => void;
  fieldRef: RefObject<MentionFieldElement | null>;
  disabled?: boolean;
  multiple?: boolean;
  kinds?: readonly MentionKindProvider[];
  onPickCandidate?: (candidate: MentionCandidate, start: number, end: number) => void;
}) {
  const isDisabled = Boolean(disabled);
  const [at, setAt] = useState<AtState | null>(null);
  const listId = useId();
  const latest = useRef({ value, at, getValue });
  latest.current = { value, at, getValue };
  const readValue = useCallback(
    () => (latest.current.getValue ? latest.current.getValue() : latest.current.value),
    [],
  );
  const baseCandidates = control?.candidates ?? [];
  const customCandidates = (kinds ?? []).flatMap((provider) =>
    provider.candidates.map((c) => ({ ...c, kind: c.kind ?? provider.id })),
  );
  const candidates = customCandidates.length ? [...baseCandidates, ...customCandidates] : baseCandidates;
  const hasControl = Boolean(control || customCandidates.length);
  const hits = at ? mentionMatches(candidates, at.query) : [];
  const open = Boolean(!isDisabled && hasControl && at);

  useEffect(() => {
    if (isDisabled || (at && !readValue().includes("@"))) setAt(null);
  }, [at, isDisabled, readValue, value]);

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
    if (isDisabled || !hasControl || caret === null) {
      setAt(null);
      return;
    }
    if (!multiple && mentionedIn(text, candidates).length > 0) {
      const found = mentionQueryAt(text, caret);
      if (!found) {
        setAt(null);
        return;
      }
    }
    const found = mentionQueryAt(text, caret);
    setAt((current) => (found ? { ...found, active: current && current.start === found.start ? current.active : 0 } : null));
  }, [candidates, hasControl, isDisabled, multiple]);

  const pick = useCallback((candidate: MentionCandidate) => {
    const current = latest.current.at;
    if (isDisabled || !hasControl || !current) return;
    const field = fieldRef.current;
    const text = readValue();
    const caret = field?.selectionStart ?? current.start + 1 + current.query.length;
    const next = insertMention(text, current.start, Math.max(caret, current.start + 1), candidate.label);
    setAt(null);
    onPickCandidate?.(candidate, current.start, current.start + 1 + candidate.label.length);
    onChange(next.text);
    caretAfter(next.caret);
  }, [caretAfter, fieldRef, hasControl, isDisabled, onChange, onPickCandidate, readValue]);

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
    if (isDisabled || !hasControl) return;
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      sync(event.currentTarget.value, event.currentTarget.selectionStart);
    }
  };

  /** The @ button: write an "@" at the caret and open the list. */
  const openFromButton = useCallback(() => {
    if (isDisabled || !hasControl) return;
    const field = fieldRef.current;
    const text = readValue();
    const caret = field?.selectionStart ?? text.length;
    const lead = caret > 0 && !/\s/.test(text[caret - 1] ?? "") ? " " : "";
    const next = text.slice(0, caret) + lead + "@" + text.slice(caret);
    const start = caret + lead.length;
    onChange(next);
    setAt({ start, query: "", active: 0 });
    caretAfter(start + 1);
  }, [caretAfter, fieldRef, hasControl, isDisabled, onChange, readValue]);

  const activeHit = open && hits.length ? hits[Math.min(at!.active, hits.length - 1)] : null;
  const optionId = (key: string) => `${listId}-${key.replace(/[^\w-]/g, "_")}`;

  const fieldProps = hasControl ? {
    "aria-autocomplete": "list" as const,
    "aria-expanded": open,
    "aria-controls": open ? listId : undefined,
    "aria-activedescendant": activeHit ? optionId(activeHit.key) : undefined,
    onKeyUp: handleKeyUp,
    onBlur: () => setAt(null),
  } : {};

  const button = hasControl ? (
    <MentionButton onOpen={openFromButton} disabled={isDisabled} />
  ) : null;

  const list = (anchor: ReactNode) => (
    <Popover open={open} onOpenChange={(next) => { if (!next) setAt(null); }}>
      <PopoverAnchor asChild>
        <span className="lens-comments-mention-field">
          {anchor}
          {hasControl ? (
            <MentionInk
              fieldRef={fieldRef}
              value={value}
              candidates={candidates}
              owner={control?.owner ?? null}
              {...(control?.ownerTitle ? { ownerTitle: control.ownerTitle } : {})}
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
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onInteractOutside={(event) => {
          if (fieldRef.current && event.target instanceof Node && fieldRef.current.contains(event.target)) event.preventDefault();
        }}
      >
        <div className="lens-comments-mention-head" role="presentation">
          {at?.query ? `Mention · “${at.query}”` : "Mention"}
        </div>
        <div id={listId} role="listbox" aria-label="Mention an agent" className="lens-comments-mention-list">
          {hits.length ? (() => {
            const labelCounts = new Map<string, number>();
            for (const candidate of candidates) {
              const lower = candidate.label.toLowerCase();
              labelCounts.set(lower, (labelCounts.get(lower) ?? 0) + 1);
            }
            const renderOption = (candidate: MentionCandidate) => {
              const selected = candidate === activeHit;
              const duplicate = (labelCounts.get(candidate.label.toLowerCase()) ?? 0) > 1;
              const disambig = duplicate
                ? (candidate.disambiguator || candidate.node || candidate.projectId || candidate.seed)
                : (candidate.node || null);
              const baseSub = candidate.note ?? (candidate.memberKind === "human" ? "Human" : null);
              const sub = [disambig, baseSub].filter(Boolean).join(" · ") || null;
              return (
                <div
                  key={candidate.key}
                  id={optionId(candidate.key)}
                  role="option"
                  aria-selected={selected}
                  className="lens-comments-mention-option"
                  data-selected={selected || undefined}
                  onPointerDown={(event) => event.stopPropagation()}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    pick(candidate);
                  }}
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
            const agentHits = hits.filter((candidate) => !candidate.kind || candidate.kind === "agent");
            const customGroups = (kinds ?? [])
              .map((provider) => ({
                id: provider.id,
                label: provider.label,
                items: hits.filter((candidate) => candidate.kind === provider.id),
              }))
              .filter((group) => group.items.length > 0);
            const hasAgentSections = agentHits.some((candidate) => candidate.section !== undefined);
            const hasSections = hasAgentSections || customGroups.length > 0;
            if (!hasSections) return hits.map(renderOption);
            const projectHits = agentHits.filter((candidate) => candidate.section === "project");
            const nexusHits = agentHits.filter((candidate) => candidate.section !== "project");
            return (
              <>
                {projectHits.length ? (
                  <div role="group" aria-label="In this project">
                    <div className="lens-comments-mention-section" role="presentation">In this project</div>
                    {projectHits.map(renderOption)}
                  </div>
                ) : null}
                {nexusHits.length ? (
                  <div role="group" aria-label={hasAgentSections ? "Everyone on Nexus" : "Agents"}>
                    <div className="lens-comments-mention-section" role="presentation">
                      {hasAgentSections ? "Everyone on Nexus" : "Agents"}
                    </div>
                    {nexusHits.map(renderOption)}
                  </div>
                ) : null}
                {customGroups.map((group) => (
                  <div key={group.id} role="group" aria-label={group.label}>
                    <div className="lens-comments-mention-section" role="presentation">{group.label}</div>
                    {group.items.map(renderOption)}
                  </div>
                ))}
              </>
            );
          })() : <p className="lens-comments-mention-empty">No matching people or agents on Nexus</p>}
        </div>
      </PopoverContent>
    </Popover>
  );

  const mentioned = control ? mentionedIn(value, baseCandidates) : [];
  const rawReaches = mentioned.map((candidate) => ({ candidate, reach: control!.reachOf(candidate.key) }));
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
  const status = reaches.some(({ reach }) => !reach.notified) ? (
    <p className="lens-comments-mention-hint" title={MENTION_SEND_TO_ONLY} role="status">
      {mentionSummary(reaches, notified)}
    </p>
  ) : null;

  return { fieldProps, handleChange, handleKeyDown, openFromButton, button, list, status };
}

export type MentionFieldHandle = {
  focus(): void;
  readonly element: HTMLTextAreaElement | null;
  openList(): void;
};

export type MentionFieldProps = {
  value: string;
  onChange: (text: string) => void;
  /** Called whenever the ID-backed mentions in `value` change. */
  onMentionsChange?: (mentions: readonly StoredMention[]) => void;
  /** Optional controlled list of mentions with durable IDs. */
  mentions?: readonly StoredMention[];
  control?: CommentMentionControl | null;
  /** Optional plugin-supplied mentionable kinds (e.g. tickets, files) shown in the same list. */
  kinds?: readonly MentionKindProvider[];
  /** Number of initial rows (1 grows with content when `autoGrow` is true). */
  rows?: number;
  /** Grow textarea height with content. Defaults to true when `rows === 1`. */
  autoGrow?: boolean;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
  readOnly?: boolean;
  autoFocus?: boolean;
  id?: string;
  name?: string;
  className?: string;
  wrapperClassName?: string;
  /** Surface options: whether multiple mentions are allowed. */
  multiple?: boolean;
  /** Whether to show the reach/status line under the field when a mention does not notify. */
  showStatus?: boolean;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>;
  onDrop?: DragEventHandler<HTMLTextAreaElement>;
  onDragOver?: DragEventHandler<HTMLTextAreaElement>;
  onFocus?: FocusEventHandler<HTMLTextAreaElement>;
  onBlur?: FocusEventHandler<HTMLTextAreaElement>;
  "data-testid"?: string;
};

/**
 * Shift existing mention spans across an edit from `prevText` to `nextText` using
 * common prefix and common suffix. Any mention touched by the edit is dropped.
 */
export function shiftMentionSpans(
  prevText: string,
  nextText: string,
  previous: readonly StoredMention[],
): StoredMention[] {
  if (!previous.length) return [];
  if (prevText === nextText) {
    return previous.filter(
      (m) =>
        m.start >= 0 &&
        m.end <= nextText.length &&
        nextText.slice(m.start, m.end).toLowerCase() === `@${m.label.toLowerCase()}`,
    );
  }
  let prefixLen = 0;
  const minLen = Math.min(prevText.length, nextText.length);
  while (prefixLen < minLen && prevText.charCodeAt(prefixLen) === nextText.charCodeAt(prefixLen)) {
    prefixLen += 1;
  }
  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    prevText.charCodeAt(prevText.length - 1 - suffixLen) === nextText.charCodeAt(nextText.length - 1 - suffixLen)
  ) {
    suffixLen += 1;
  }
  const oldEditStart = prefixLen;
  const oldEditEnd = prevText.length - suffixLen;
  const delta = nextText.length - prevText.length;

  const shifted: StoredMention[] = [];
  for (const m of previous) {
    let start: number;
    let end: number;
    if (m.end <= oldEditStart) {
      start = m.start;
      end = m.end;
    } else if (m.start >= oldEditEnd) {
      start = m.start + delta;
      end = m.end + delta;
    } else {
      // Edit overlapped or modified this mention span — drop it.
      continue;
    }
    if (
      start >= 0 &&
      end <= nextText.length &&
      nextText.slice(start, end).toLowerCase() === `@${m.label.toLowerCase()}`
    ) {
      shifted.push(start === m.start && end === m.end ? m : { ...m, start, end });
    }
  }
  return shifted;
}

function reconcileMentions(
  prevText: string,
  nextText: string,
  previous: readonly StoredMention[],
  candidates: readonly MentionCandidate[],
  picked?: StoredMention,
): StoredMention[] {
  const bySpan = new Map<string, StoredMention>();
  for (const m of shiftMentionSpans(prevText, nextText, previous)) {
    if (picked && m.start < picked.end && m.end > picked.start) continue;
    bySpan.set(`${m.start}:${m.end}`, m);
  }
  if (picked) {
    bySpan.set(`${picked.start}:${picked.end}`, picked);
  }
  for (const span of mentionSpans(nextText, candidates)) {
    const key = `${span.at}:${span.end}`;
    if (!bySpan.has(key)) {
      bySpan.set(key, {
        id: span.candidate.seed || span.candidate.key,
        kind: span.candidate.kind ?? "agent",
        label: span.candidate.label,
        start: span.at,
        end: span.end,
        ...(span.candidate.node ? { node: span.candidate.node } : {}),
      });
    }
  }
  return [...bySpan.values()].sort((a, b) => a.start - b.start);
}

/**
 * The single @mention text field for Lens surfaces and plugins.
 */
export const MentionField = forwardRef<MentionFieldHandle, MentionFieldProps>(function MentionField(
  {
    value,
    onChange,
    onMentionsChange,
    mentions: controlledMentions,
    control,
    kinds,
    rows = 1,
    autoGrow = rows === 1,
    label,
    placeholder,
    disabled = false,
    readOnly = false,
    autoFocus = false,
    id,
    name,
    className,
    wrapperClassName,
    multiple = true,
    showStatus = true,
    onKeyDown,
    onPaste,
    onDrop,
    onDragOver,
    onFocus,
    onBlur,
    "data-testid": testId,
  },
  ref,
) {
  const inheritedControl = useMentionsControl();
  const effectiveControl = control === undefined ? inheritedControl : control;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevTextRef = useRef<string>(value);
  prevTextRef.current = value;
  const trackedRef = useRef<readonly StoredMention[]>(controlledMentions ?? []);
  if (controlledMentions) trackedRef.current = controlledMentions;
  const pendingPickRef = useRef<StoredMention | undefined>(undefined);
  const allCandidates = [
    ...(effectiveControl?.candidates ?? []),
    ...(kinds ?? []).flatMap((k) => k.candidates.map((c) => ({ ...c, kind: c.kind ?? k.id }))),
  ];

  const emitChange = useCallback(
    (nextText: string) => {
      const prevText = prevTextRef.current;
      const picked = pendingPickRef.current;
      pendingPickRef.current = undefined;
      const nextMentions = reconcileMentions(prevText, nextText, trackedRef.current, allCandidates, picked);
      prevTextRef.current = nextText;
      trackedRef.current = nextMentions;
      onChange(nextText);
      onMentionsChange?.(nextMentions);
    },
    [allCandidates, onChange, onMentionsChange],
  );

  const mentions = useCommentMentions({
    control: effectiveControl,
    value,
    onChange: emitChange,
    fieldRef: textareaRef,
    disabled: disabled || readOnly,
    multiple,
    kinds,
    onPickCandidate: (candidate, start, end) => {
      pendingPickRef.current = {
        id: candidate.seed || candidate.key,
        kind: candidate.kind ?? "agent",
        label: candidate.label,
        start,
        end,
        ...(candidate.node ? { node: candidate.node } : {}),
      };
    },
  });

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        textareaRef.current?.focus();
      },
      get element() {
        return textareaRef.current;
      },
      openList() {
        mentions.openFromButton();
      },
    }),
    [mentions.openFromButton],
  );

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || !autoGrow) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
  }, [value, autoGrow]);

  const { onBlur: mentionBlur, ...restFieldProps } = mentions.fieldProps;

  const textarea = (
    <Textarea
      bare
      ref={textareaRef}
      id={id}
      name={name}
      rows={rows}
      value={value}
      onValueReconcile={emitChange}
      aria-label={label}
      placeholder={placeholder}
      disabled={disabled}
      readOnly={readOnly}
      autoFocus={autoFocus}
      className={className}
      data-testid={testId}
      {...restFieldProps}
      onChange={(event) => {
        emitChange(event.target.value);
        mentions.handleChange(event);
      }}
      onKeyDown={(event) => {
        if (mentions.handleKeyDown(event)) return;
        onKeyDown?.(event);
      }}
      onPaste={onPaste}
      onDrop={onDrop}
      onDragOver={onDragOver}
      onFocus={onFocus}
      onBlur={(event) => {
        mentionBlur?.();
        onBlur?.(event);
      }}
    />
  );

  const content = mentions.list(textarea);
  if (!wrapperClassName && !showStatus) {
    return content;
  }
  return (
    <div className={wrapperClassName}>
      {content}
      {showStatus ? mentions.status : null}
    </div>
  );
});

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
