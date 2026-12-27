// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { clearVisitedSites, forgetSite, keptAddress, rememberSite, togglePinnedSite, useSitePlaces } from "./sitePlaces";
import { readSearchEngine, writeSearchEngine } from "./searchEngine";

describe("sites that are kept", () => {
  beforeEach(() => window.localStorage.clear());

  it("puts the last visited site first, once, and clears them without the pinned ones", () => {
    const { result } = renderHook(useSitePlaces);
    act(() => {
      rememberSite("https://one.example/", "One", 1);
      rememberSite("https://two.example/", "Two", 2);
      rememberSite("https://one.example/#part", "One", 3);
      togglePinnedSite("https://two.example/", "Two");
    });
    expect(result.current.visited.map(({ url, at }) => [url, at])).toEqual([["https://one.example/", 3], ["https://two.example/", 2]]);
    act(() => forgetSite("https://one.example/"));
    expect(result.current.visited).toHaveLength(1);
    act(clearVisitedSites);
    expect(result.current.visited).toEqual([]);
    expect(result.current.pinned).toEqual([{ url: "https://two.example/", title: "Two" }]);
    act(() => { togglePinnedSite("https://two.example/", "Two"); });
    expect(result.current.pinned).toEqual([]);
  });

  it.each(["https://one.example/?token=a", "https://one.example/cb?code=1&x=2", "https://one.example/?access_token=a", "https://one.example/?sessionId=a", "https://one.example/?X-Amz-Signature=a", "file:///x"])(
    "never keeps %s", (url) => {
      expect(keptAddress(url)).toBeNull();
      const { result } = renderHook(useSitePlaces);
      act(() => {
        rememberSite(url, "Secret");
        togglePinnedSite(url, "Secret");
      });
      expect(result.current).toEqual({ pinned: [], visited: [] });
    });

  it("keeps no sign-in and no part after the hash", () => {
    expect(keptAddress("https://me:pass@one.example/a?page=2#x")).toBe("https://one.example/a?page=2");
  });

  it("does not keep what was searched for", () => {
    const { result } = renderHook(useSitePlaces);
    act(() => rememberSite("https://duckduckgo.com/?q=private+words", "private words at DuckDuckGo"));
    expect(result.current.visited).toEqual([]);
  });

  it("drops unreadable and unsafe records", () => {
    window.localStorage.setItem("lens.browser.places", JSON.stringify({
      pinned: [{ url: "javascript:alert(1)", title: "x" }, 4, { url: "https://one.example/", title: "One" }], visited: "no",
    }));
    const { result } = renderHook(useSitePlaces);
    expect(result.current).toEqual({ pinned: [{ url: "https://one.example/", title: "One" }], visited: [] });
  });

  it("searches with DuckDuckGo until another engine is chosen", () => {
    expect(readSearchEngine()).toBe("duckduckgo");
    writeSearchEngine("brave");
    expect(readSearchEngine()).toBe("brave");
    window.localStorage.setItem("lens.browser.searchEngine", "unknown");
    expect(readSearchEngine()).toBe("duckduckgo");
  });
});
