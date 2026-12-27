import type { NexusConversationRow } from "./chatContract";
import { hasPastedContentWrapper, unwrapPastedContent } from "./pastedContent";

const written = (row: NexusConversationRow) => row.mine && !row.tool && !row.channel && !row.systemLine && !!row.body.trim();
const answers = (row: NexusConversationRow) => !row.mine && !row.systemLine && !row.turnFailed && row.authorKind !== "system" && !!(row.tool || row.body.trim());

/** The person's last message, while nothing has come back on it. */
export function unanswered(rows: readonly NexusConversationRow[]): NexusConversationRow | null {
  for (let at = rows.length - 1; at >= 0; at--) {
    if (answers(rows[at]!)) return null;
    if (written(rows[at]!)) return rows[at]!;
  }
  return null;
}

const plain = (text: string) => (hasPastedContentWrapper(text) ? unwrapPastedContent(text) : text).trim();

/** For one chat, by text: when it was asked again, for the message that stands there as `of`, and when somebody
 * wrote the same words anew after that. */
export type AskedAgain = Map<string, { at: number; of?: string }[]>;

export function noteSent(chats: Map<string, AskedAgain>, chat: string, text: string, of?: string, at = Date.now()): void {
  const sent = chats.get(chat)?.get(text.trim());
  if (sent) sent.push({ at, of });
  else if (of !== undefined) chats.set(chat, new Map(chats.get(chat)).set(text.trim(), [{ at, of }]));
}

/** A message that was asked again stands in the place of the try before it, in the same words. Nexus records every
 * try and does not say which belong together, so this goes by the text and by what was last done with it before the
 * row came. What somebody wrote anew always stays, and so does a message in other words. */
export function oncePerQuestion(rows: readonly NexusConversationRow[], sent: AskedAgain | undefined): readonly NexusConversationRow[] {
  if (!sent?.size) return rows;
  const again = (row: NexusConversationRow, before: NexusConversationRow) => {
    const of = sent.get(plain(row.body))?.filter(one => one.at <= row.when).at(-1)?.of;
    // The message that started an agent stands there without what Lens put before it.
    return of !== undefined && [plain(row.body), plain(of)].includes(plain(before.body));
  };
  const shown: NexusConversationRow[] = [];
  for (const row of rows) {
    const before = shown.at(-1);
    if (before && written(before) && written(row) && again(row, before)) {
      shown[shown.length - 1] = { ...row, body: before.body, when: before.when, summary: before.summary };
    } else shown.push(row);
  }
  return shown;
}
