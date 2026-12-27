// The place in a chat where a question for the person came up.
import { ArrowLeft } from "lucide-react";
import { returnFromChat, type ChatPlace, type WaitingQuestion } from "@/stores/workbench/chatPlace";
import type { SurfaceHeaderDeclaration, SurfaceHeaderItem } from "@/ui/workbench/frame/surfaceHeader";

type Row = {
  key: string; messageId?: string | null; mine: boolean; when: number; body: string; tool?: unknown;
};

/** An agent asks a moment before or after the request is written down. */
const AROUND_MS = 15 * 60_000;

/** Letters and numbers only: a chat draws what was written with marks of its own. */
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The row the question stands in. `sure`: it says the question itself. If not,
 * it is only the last one of the agent before the question was asked. Null: this part of
 * the chat is not here.
 */
export function questionRow(rows: readonly Row[], { messageId, ref, askedAt, title }: WaitingQuestion): { key: string; sure: boolean } | null {
  const said = rows.filter((row) => !row.tool);
  if (messageId) {
    const asked = said.find((row) => row.messageId === messageId);
    if (asked) return { key: asked.key, sure: true };
  }
  if (!askedAt) return null;
  const named = ref ? new RegExp(`\\b${ref.replace(/[^\w-]/g, "")}\\b`) : null;
  const words = plain(title ?? "");
  const [closest] = said.filter((row) => !row.mine && Math.abs(row.when - askedAt) < AROUND_MS
    && (named?.test(row.body) || (words.length > 11 && plain(row.body).includes(words)))).sort((a, b) => Math.abs(a.when - askedAt) - Math.abs(b.when - askedAt));
  if (closest) return { key: closest.key, sure: true };
  const before = said.filter((row) => !row.mine && row.when > 0 && row.when <= askedAt);
  // Older than all that is here: its place is not known.
  return before.length ? { key: before.at(-1)!.key, sure: false } : null;
}

/** Words as a string of a style sheet: everything that is no letter or number is written as its code. */
const styled = (text: string) => `"${text.replace(/[^\p{L}\p{N} ]/gu, (sign) => `\\${sign.codePointAt(0)!.toString(16)} `)}"`;

const PLATE = "padding: 14px 16px; border-radius: 14px; background: var(--lens-bg-hover); box-shadow: var(--lens-rim, inset 0 0 0 1px var(--lens-border-default));";

/**
 * Marks the place for as long as the question waits: the row that asks it, or
 * the question itself under the row it came after. A rule and not an
 * attribute: rows come and go while one scrolls.
 */
export function WaitingHere({ at: { key, sure }, title = "" }: { at: { key: string; sure: boolean }; title?: string }) {
  const row = `.nx-main [data-chat-row-id="${CSS.escape(key)}"] > :first-child`;
  return <style>{sure ? `@layer lens-features {
      ${row} { ${PLATE} }
      ${row}::after { content: "This is waiting for you"; display: block; margin-top: 7px; color: var(--lens-text-muted); font: 400 .84375rem/1.4 var(--lens-font-ui); }
    }` : `@layer lens-features {
      ${row}::after { ${PLATE} content: ${styled(title)} "\\A " "This is waiting for you"; display: block; margin-top: 16px; white-space: pre-line; color: var(--lens-text-secondary); font: 400 .90625rem/1.6 var(--lens-font-ui); }
    }`}</style>;
}

/** The way back to where the person was, in the head of the chat. */
export function withWayBack(decl: SurfaceHeaderDeclaration | null, place: ChatPlace | null): SurfaceHeaderDeclaration | null {
  if (!decl || !place?.origin) return decl;
  const back: SurfaceHeaderItem = {
    id: "way-back", kind: "tool", display: "text", label: `Back to ${place.origin.title}`, icon: <ArrowLeft aria-hidden="true" />, onSelect: returnFromChat,
  };
  return { ...decl, items: [back, ...decl.items ?? []] };
}
