import type { NexusConversationRow } from "./chatContract";
import { hasPastedContentWrapper, unwrapPastedContent } from "./pastedContent";

/** What a person typed to start an agent, and the launch prompt it travelled in. */
export type FirstMessage = { prompt: string; text: string; when: number };

/** Only recent chats need theirs; an older one shows its recorded prompt. */
export const MAX_FIRST_MESSAGES = 16;

const same = (body: string, prompt: string) =>
  (hasPastedContentWrapper(body) ? unwrapPastedContent(body) : body).trim() === prompt.trim();

export const SETUP_STEP = "Loads its skills";

/** What Lens itself tells a new agent when the person wrote nothing. */
const SETUP_ONLY = /^(?:Your role is [^\n]+\.\n)?Load skills: [^\n]+$/;

/** An agent started without a message: its setup line is a quiet step, not the person's words. */
function quietSetup(rows: readonly NexusConversationRow[]): readonly NexusConversationRow[] {
  const at = rows.findIndex(row => row.mine && !row.tool && !row.channel);
  const row = rows[at];
  if (!row || !SETUP_ONLY.test((hasPastedContentWrapper(row.body) ? unwrapPastedContent(row.body) : row.body).trim())) return rows;
  return rows.map(each => each !== row ? each : { ...row, author: "lens", authorKind: "system", mine: false, systemLine: true, body: SETUP_STEP, summary: null });
}

/** The chat opens with the person's own words: before the harness has recorded
 * the launch prompt, and in place of the skill lines once it has. */
export function withFirstMessage(
  rows: readonly NexusConversationRow[],
  first: FirstMessage | undefined,
  author: string,
  sessionId: string,
): readonly NexusConversationRow[] {
  if (!first?.text) return quietSetup(rows);
  const at = rows.findIndex(row => row.mine && !row.tool && !row.channel && same(row.body, first.prompt));
  if (at < 0 && rows.some(row => row.mine)) return rows;
  const opened: NexusConversationRow = at < 0 ? {
    key: `first-message:${sessionId}`, author, authorKind: "human", sessionId,
    mine: true, when: first.when, body: first.text,
  } : { ...rows[at], body: first.text, summary: null };
  const before = at < 0 ? [] : rows.slice(0, at);
  const after = at < 0 ? rows : rows.slice(at + 1);
  return [...before, opened, ...after];
}
