// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useTranscriptPaintKey } from "./useTranscriptPaintKey";

it("waits for a replaced window and ignores edits, sliding tails and paging", () => {
  const initialProps = { source: "a", connected: true, ids: "abc" };
  const { result, rerender, unmount } = renderHook(({ source, connected, ids }) =>
    useTranscriptPaintKey("chat", source, connected, [...ids].map(key => ({ key }))), { initialProps });
  const first = result.current;
  rerender({ source: "a", connected: false, ids: "abc" });
  rerender({ source: "b", connected: true, ids: "abc" });
  expect(result.current).toBe(first);
  rerender({ source: "b", connected: true, ids: "xyz" });
  const next = result.current;
  expect(next).not.toBe(first);
  for (const ids of ["xyzq", "yzqr", "xyzqr", "xyzqr"]) {
    rerender({ source: ids, connected: true, ids });
    expect(result.current).toBe(next);
  }
  unmount();
});
