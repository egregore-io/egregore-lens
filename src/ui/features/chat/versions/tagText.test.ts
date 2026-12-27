import { describe, expect, it } from "vitest";
import { defaultRehypePlugins } from "streamdown";
import { isHtmlTag } from "../rendering/htmlTags";
import { splitTags, type TextPart } from "./tagText";

const split = (text: string) => splitTags(text, (name) => name === "notification");
/** What a reader gets back when the parts are put together again. */
const whole = (parts: TextPart[]) => parts.map((part) => (part.kind === "text" ? part.text : part.source)).join("").replace(/\s+/g, "");

describe("the tags in an agent's text", () => {
  it("become parts with name, attributes, content and source", () => {
    expect(split('Before.\n\n<plan step="2" owner=\'a &amp; b\' done>\nMove **it**.\n</plan>\n\nAfter.')).toEqual([
      { kind: "text", text: "Before." },
      { kind: "tag", name: "plan", attrs: [["step", "2"], ["owner", "a & b"], ["done", ""]], body: "Move **it**.", source: '<plan step="2" owner=\'a &amp; b\' done>\nMove **it**.\n</plan>' },
      { kind: "text", text: "After." },
    ]);
  });
  it("count anywhere when they are known, else only as a block", () => {
    expect(split("So <notification>x</notification> it is").map((part) => part.kind)).toEqual(["text", "tag", "text"]);
    expect(split("So <plan>x</plan> it is")).toHaveLength(1);
    expect(split("<plan>x</plan> it is")).toHaveLength(1);
  });
  it("stay as written in code, when broken and while they arrive", () => {
    for (const text of ["`<notification>x</notification>`", "```xml\n<plan>\nx\n</plan>\n```", "``a ` <notification>x</notification>``", "~~~\n<plan>x</plan>",
      "<notification>half", "<plan>\nhalf", "<plan step=", "a <b and c> d", "</plan>", "<div>\nx\n</div>"]) {
      expect(split(text), text).toEqual([{ kind: "text", text }]);
    }
  });
  it("find their own end when they are nested or name it in code", () => {
    const [tag] = split("<plan>\n<plan>a</plan>\n`</plan>`\n</plan>");
    expect(tag).toMatchObject({ kind: "tag", body: "<plan>a</plan>\n`</plan>`" });
  });
  it("lose nothing", () => {
    for (const text of ["a\n\n<x/>\n\n<notification level=warning>b</notification> c\n<y>\n", "<x>1</x>\n<x>2</x>", "1 < 2 <notification></notification>"]) {
      expect(whole(split(text)), text).toBe(text.replace(/\s+/g, ""));
    }
  });
  it("are HTML exactly where the sanitizer lets them through", () => {
    const [, schema] = defaultRehypePlugins.sanitize as unknown as [unknown, { tagNames: string[] }];
    expect(schema.tagNames.filter((name) => !isHtmlTag(name))).toEqual([]);
    expect(["plan", "script", "thinking", "u", "iframe"].filter(isHtmlTag)).toEqual([]);
  });
});
