// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { askedAddress } from "./askedAddress";

const asked = (value: string) => askedAddress(value, "duckduckgo");

describe("what was typed in the address field", () => {
  it.each([
    ["example.com", "https://example.com/"],
    ["docs.example.com/a page", "https://docs.example.com/a%20page"],
    ["localhost:3000", "http://localhost:3000/"],
    ["boards.localhost/x?y=1", "http://boards.localhost/x?y=1"],
    ["127.0.0.1:6006", "http://127.0.0.1:6006/"],
    ["[::1]:8080", "http://[::1]:8080/"],
    ["router:8080", "https://router:8080/"],
    ["name:8080", "https://name:8080/"],
    ["8.8.8.8", "https://8.8.8.8/"],
    ["münchen.de", "https://xn--mnchen-3ya.de/"],
    ["  https://one.example/x  ", "https://one.example/x"],
  ])("opens %s", (typed, url) => {
    expect(asked(typed)).toEqual({ kind: "open", url });
  });

  it.each(["tide tables", "harbour", "example.com opening times", "site:example.com", "note: buy rope", "3.5", "v1.2.3", "me@example.com", "what?", "a/b testing", "C++"])(
    "looks for the words %s", (typed) => {
      expect(asked(typed)).toEqual({ kind: "search", words: typed, url: `https://duckduckgo.com/?q=${encodeURIComponent(typed)}` });
    });

  it("looks with the engine that was chosen", () => {
    expect(askedAddress("tide & moon", "brave")).toMatchObject({ url: "https://search.brave.com/search?q=tide%20%26%20moon" });
  });

  it.each(["javascript:alert(1)", "javascript:123", "javascript:80/x", "data:80/x", "blob:80", "data:text/html,x", "file:///etc/passwd", "ftp://one.example/", "about:blank", "https://", "/home/me/notes.md", "~/notes.md", "C:\\notes.md"])(
    "neither opens nor sends %s", (typed) => {
      expect(asked(typed)?.kind).toBe("refused");
    });

  it("does nothing with an empty field", () => expect(asked("  ")).toBeNull());
});
