// A reference drawn as a chip (Owner 2026-11-25, direction A of the approved
// reference-styles mock-ups): one tint per kind (decision pink, channel
// Nexus violet, file gold), ticket and agent neutral because the status ring
// and the avatar carry their colour, and the quietest chip for other Nexus
// links. The prefix becomes the mark: `!` the ring or the diamond, `#` the
// channel mark, `@` the avatar.
//
// What was written stays the chip's text (visually hidden): copying a chip
// gives exactly what was written, and it is the chip's accessible name. What
// the chip SHOWS is drawn from an attribute (never parsed as markup), so a
// title, path or name can never inject anything.
import {
  forwardRef,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { Braces, FileCode2, FileImage, FileText, FileX2, Folder, GitCommitHorizontal, Globe, Hash, MessageSquare } from "lucide-react";
import { cn } from "@/lib/utils";
import { Identicon, StatusRingGlyph } from "@/ui/design/primitives";
import { ticketStage } from "./ticketStatus";
import "./chips.css";

export type ChipKind = "question" | "ticket" | "decision" | "discussion" | "channel" | "agent" | "file" | "commit" | "symbol" | "link";
export type ChipState = "loading" | "done" | "cancelled" | "withdrawn" | "missing";

const ROLE: Record<ChipKind, string> = {
  question: "question",
  ticket: "ticket",
  decision: "decision",
  discussion: "discussion",
  channel: "channel",
  agent: "agent",
  file: "file",
  commit: "commit",
  symbol: "symbol",
  link: "Nexus link",
};

type ChipOwn = {
  kind: ChipKind;
  /** Exactly as written (`!T-24`, `#Nexus`, the full path): the chip's text, name and copy. */
  written: string;
  /** What the chip shows (`T-24`, `Nexus`, `nexus-pty/tmux.rs`). */
  label: string;
  /** Faint suffix shown after the label (a file's `:104`). */
  suffix?: string;
  mark: ReactNode;
  state?: ChipState | null;
  /** Kind and state in words, for assistive technology (`In review`, `not found`). */
  description?: string;
  /** The registry kind id (`ticket`, `lens.nexus/agent`), as `data-kind`. */
  referenceKind?: string;
  /** Unsent agent-peek chat draft kept in memory for this chip. */
  hasDraft?: boolean;
  /** Whether this chip represents a remote peer agent (`name@node`). */
  peer?: boolean;
  /** The peer's node; picks the connection's stable colour (T-1057). */
  peerNode?: string | null;
};

type ElementProps = Omit<AnchorHTMLAttributes<HTMLElement> & ButtonHTMLAttributes<HTMLElement>, "children" | "type">;
/** `button` (opens through its kind), `a` (a file link, keeping its href), `span` (shown only, inside a peek). */
export type ReferenceChipProps = ChipOwn & { as?: "button" | "a" | "span" } & ElementProps;

const labelSegmenter = new Intl.Segmenter();
const SHORT_LABEL_LIMIT = 24;

function isLongLabel(label: string): boolean {
  if (label.length <= SHORT_LABEL_LIMIT) return false;
  let count = 0;
  for (const _ of labelSegmenter.segment(label)) {
    if (++count > SHORT_LABEL_LIMIT) return true;
  }
  return false;
}

export const ReferenceChip = forwardRef<HTMLElement, ReferenceChipProps>(function ReferenceChip(props, ref) {
  const { kind, written, label, suffix, mark, state, description, referenceKind, hasDraft, peer, peerNode, className, as = "button", ...rest } = props;
  const fileParts = kind === "file" ? middleSplit(label) : null;
  const body = (
    <>
      <span className="lens-refchip-mark" aria-hidden="true">{mark}</span>
      <span className="lens-refchip-written">{written}</span>
      {fileParts ? (
        // A file shortens in the middle, never losing its end (name, extension, :line).
        <span className="lens-refchip-label" aria-hidden="true" data-middle="true">
          <span className="lens-refchip-head" data-label={fileParts[0]} />
          <span className="lens-refchip-tail" data-label={fileParts[1]} />
          {suffix ? <span className="lens-refchip-suffix" data-label={suffix} /> : null}
        </span>
      ) : (
        <span className="lens-refchip-label" aria-hidden="true" data-label={label} />
      )}
      {peer ? (
        <span className="lens-refchip-peer" aria-hidden="true">
          <Globe className="lens-refchip-peer-icon" strokeWidth={2} />
        </span>
      ) : null}
      {hasDraft ? <span className="lens-refchip-draft" aria-hidden="true" title="Unsent draft" /> : null}
    </>
  );
  const shared = {
    ...rest,
    ref: ref as never,
    className: cn("lens-refchip", `lens-refchip--${kind}`, state ? `is-${state}` : null, className),
    "data-chip": kind,
    "data-chip-state": state ?? "ready",
    "data-long-label": isLongLabel(label) || undefined,
    ...(peer ? { "data-peer-agent": "true" } : {}),
    ...(peer && peerNode ? { "data-peer-colour": peerColour(peerNode) } : {}),
    ...(hasDraft ? { "data-has-draft": "true" } : {}),
    ...(referenceKind ? { "data-kind": referenceKind } : {}),
    "aria-roledescription": ROLE[kind],
    ...(description ? { "aria-description": description } : {}),
  };
  if (as === "a") return <a {...shared}>{body}</a>;
  if (as === "span") return <span {...shared}>{body}</span>;
  return <button type="button" {...shared}>{body}</button>;
});

/** A label's end kept whole when it must shorten: up to its last 12 characters. */
export function middleSplit(label: string): [string, string] {
  const graphemes = Array.from(labelSegmenter.segment(label), ({ segment }) => segment);
  const cut = Math.min(graphemes.length, Math.max(4, graphemes.length - 12));
  return [graphemes.slice(0, cut).join(""), graphemes.slice(cut).join("")];
}

// ---- marks ---------------------------------------------------------------

/** The board's own status ring; while the ticket is read, an empty one. */
export function TicketMark({ status, scope }: { status: string | null; scope?: string }) {
  if (!status) return <svg className="lens-board-status-ring" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.5" /></svg>;
  return <StatusRingGlyph stage={ticketStage({ status, egregoreProjectId: scope ?? "" })} />;
}

/** A decision's diamond: a dot while open, a check once decided, dashed once withdrawn. */
export function DecisionMark({ state }: { state: string | null }) {
  if (state === "decided") {
    return (
      <svg className="lens-refchip-icon" data-decision-mark="decided" viewBox="0 0 14 14" aria-hidden="true">
        <path d="m2.2 7.1 3.1 3.1 6.5-6.7" fill="none" stroke="var(--lens-good)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (state === "withdrawn") {
    return (
      <svg className="lens-refchip-icon" viewBox="0 0 14 14" aria-hidden="true">
        <path d="M7 1.6l5.4 5.4L7 12.4 1.6 7z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2 2" />
      </svg>
    );
  }
  return (
    <svg className="lens-refchip-icon" viewBox="0 0 14 14" aria-hidden="true">
      <path d="M7 1.6l5.4 5.4L7 12.4 1.6 7z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <circle cx="7" cy="7" r="1.7" fill="currentColor" />
    </svg>
  );
}

/** The channel mark: crisp Lucide `#` (Hash). */
export function ChannelMark() {
  return <Hash className="lens-refchip-icon" aria-hidden="true" strokeWidth={2.1} />;
}

/** A person or agent: the identicon the rail and board draw for the same name. */
export function AgentMark({ name }: { name: string }) {
  return <Identicon seed={name} className="lens-refchip-avatar" />;
}

/** Splits a qualified peer agent name (`box@agent-box`) into short name and node. */
export function splitPeerAgentName(name: string): { displayName: string; peerNode: string | null } {
  const at = name.indexOf("@");
  if (at <= 0 || at >= name.length - 1) return { displayName: name, peerNode: null };
  return { displayName: name.slice(0, at), peerNode: name.slice(at + 1) };
}

/**
 * T-1057: each peer connection (node) gets one stable colour from the project
 * palette, so every agent on the same node shares it and it never changes
 * between sessions or windows. `box@agent-box` and `box@agent-box.local` name
 * the same node. Local agents get none and keep the neutral chip.
 */
export const PEER_COLOURS = ["blue", "amber", "pink", "green", "purple", "orange", "indigo", "red"] as const;
export type PeerColour = (typeof PEER_COLOURS)[number];

export function peerColour(node: string): PeerColour {
  const key = node.trim().toLowerCase().replace(/\.+$/, "").replace(/\.local$/, "");
  // FNV-1a over UTF-16 code units: small, stable and well spread for short names.
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return PEER_COLOURS[hash % PEER_COLOURS.length]!;
}

export type FileMarkType = "code" | "text" | "image" | "missing" | "folder";

export function FileMark({ type }: { type: FileMarkType }) {
  const Icon = type === "image" ? FileImage : type === "text" ? FileText : type === "missing" ? FileX2 : type === "folder" ? Folder : FileCode2;
  return <Icon className="lens-refchip-icon" aria-hidden="true" strokeWidth={1.75} />;
}

export function MessageMark() {
  return <MessageSquare className="lens-refchip-icon" aria-hidden="true" strokeWidth={1.75} />;
}

export function CommitMark() {
  return <GitCommitHorizontal className="lens-refchip-icon" aria-hidden="true" strokeWidth={1.85} />;
}

export function SymbolMark() {
  return <Braces className="lens-refchip-icon" aria-hidden="true" strokeWidth={1.85} />;
}

// ---- file names ----------------------------------------------------------

const GENERIC_FOLDERS = new Set(["src", "lib", "app", "core", "crates", "records", "reviews", "dist", "build", "ui"]);
const TEXT_FILE = /\.(md|mdx|txt|rst|adoc|log|csv)$/i;
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

/** A file chip's text: its name, with its folder when that folder says something (`nexus-pty/tmux.rs`, not `src/tmux.rs`). */
export function fileChipLabel(path: string): string {
  const parts = path.replace(/\/+$/, "").split("/").filter(Boolean);
  const name = parts[parts.length - 1] ?? path;
  const parent = parts[parts.length - 2] ?? "";
  if (parent && !GENERIC_FOLDERS.has(parent) && parent.length + name.length <= 24) return `${parent}/${name}`;
  const grand = parts[parts.length - 3] ?? "";
  if (parent === "src" && grand && !GENERIC_FOLDERS.has(grand) && grand.length + name.length <= 24) return `${grand}/${name}`;
  return name;
}

export function fileMarkType(path: string): FileMarkType {
  if (IMAGE_FILE.test(path)) return "image";
  if (TEXT_FILE.test(path)) return "text";
  return "code";
}
