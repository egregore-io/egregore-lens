// What the person has in front of them goes along with a message, for the agent
// alone. It stands last in the text, before the attachments, and is never drawn.

const LOOKED_AT = /(?:^|\n\n)\(I am looking at this [^:\n]{1,60}: [^\n]+\)[ \t]*(?=\s*$|\n\nAttachments:\n- )/;

/** The words as they are sent. `what` is "this file", "this mock-up" and the like. */
export const withLookedAt = (text: string, at: Readonly<{ words: string; link: string }> | null) =>
  at ? `${text}\n\n(I am looking at ${at.words}: ${at.link})`.trim() : text;

/** The words as they are shown. */
export const withoutLookedAt = (text: string) =>
  text.includes("(I am looking at this ") ? text.replace(LOOKED_AT, "") : text;

/** Words changed by the person, with what went along with them before. */
export function keepLookedAt(before: string, words: string) {
  const along = before.includes("(I am looking at this ") ? LOOKED_AT.exec(before)?.[0].trim() : undefined;
  return along ? `${words}\n\n${along}`.trim() : words;
}
