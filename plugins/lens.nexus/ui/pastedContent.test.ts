import { describe, expect, it } from "vitest";
import { unwrapPastedContent } from "./pastedContent";
import {
  PASTED_DM_PAIR_TURN,
  PASTED_PLAIN_TEXT_TURN,
  PASTED_THREAD_TURN,
  PASTED_WITH_TRAILING_TEXT_TURN,
} from "./pastedContentFixtures";

describe("paste envelope", () => {
  it("unwraps a real bus turn to the batch it holds", () => {
    const text = unwrapPastedContent(PASTED_THREAD_TURN);
    expect(text.startsWith("<nexus-batch ")).toBe(true);
    expect(text.endsWith("</nexus-batch>")).toBe(true);
    expect(text).not.toContain("pasted_content");
  });

  it("keeps every message of a real two-message batch", () => {
    const text = unwrapPastedContent(PASTED_DM_PAIR_TURN);
    expect(text.match(/<nexus from=/g)).toHaveLength(2);
    expect(text).not.toContain("pasted_content");
  });

  it("keeps the text typed after the envelope in the same turn", () => {
    const text = unwrapPastedContent(PASTED_WITH_TRAILING_TEXT_TURN);
    expect(text).not.toContain("pasted_content");
    expect(text).toMatch(/<\/nexus-batch>\n\ncan you run two subagents\?/);
  });

  it("shows pasted plain text as the text itself", () => {
    expect(unwrapPastedContent(PASTED_PLAIN_TEXT_TURN)).toBe(
      "https://github.com/thesysdev/openui\n\nI think we can use this? can we?",
    );
  });

  it("accepts any id, a bare close, and several envelopes in one turn", () => {
    expect(
      unwrapPastedContent('a\n<pasted_content id="x9">\none\n</pasted_content id="x9">\nb\n<pasted_content>two</pasted_content>\nc'),
    ).toBe("a\none\nb\ntwo\nc");
  });

  it("ends an envelope only at the close that repeats its id", () => {
    expect(
      unwrapPastedContent('<pasted_content id="aa">\nsee </pasted_content id="bb"> here\n</pasted_content id="aa">'),
    ).toBe("see  here");
  });

  it("drops a stray envelope tag of a cut-off turn", () => {
    expect(unwrapPastedContent('<pasted_content id="7be1">\nhello')).toBe("hello");
    expect(unwrapPastedContent('hello\n</pasted_content id="7be1">')).toBe("hello");
  });

  it("leaves a row without an envelope untouched", () => {
    const text = "  plain <b>text</b>\n";
    expect(unwrapPastedContent(text)).toBe(text);
  });
});
