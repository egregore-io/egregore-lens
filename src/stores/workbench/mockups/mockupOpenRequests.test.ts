// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  consumeMockupOpenRequest,
  requestMockupOpen,
  useMockupOpenRequest,
} from "./mockupOpenRequests";

describe("mock-up open requests", () => {
  it("delivers a request once to the mounted pane and clears it on consume", () => {
    const { result } = renderHook(() => useMockupOpenRequest());

    act(() => {
      requestMockupOpen("/work/mockups/home.html", {
        ticketId: "T-332",
        targetSurfaceId: "surface-mockups",
      });
    });
    const request = result.current;
    expect(request).toMatchObject({
      path: "/work/mockups/home.html",
      ticketId: "T-332",
      targetSurfaceId: "surface-mockups",
    });

    let consumed = false;
    act(() => {
      consumed = consumeMockupOpenRequest(request!.nonce);
    });
    expect(consumed).toBe(true);
    expect(result.current).toBeNull();
    // StrictMode's second effect must not handle the same request again.
    expect(consumeMockupOpenRequest(request!.nonce)).toBe(false);
  });

  it("keeps a request issued before the pane mounts, and omits absent options", () => {
    requestMockupOpen("/work/mockups/plain.html");
    const { result } = renderHook(() => useMockupOpenRequest());
    expect(result.current).toEqual({
      path: "/work/mockups/plain.html",
      nonce: expect.any(Number),
    });
    act(() => {
      consumeMockupOpenRequest(result.current!.nonce);
    });
  });

  it("refuses a stale nonce once a newer request replaced it", () => {
    requestMockupOpen("/work/mockups/a.html");
    const { result } = renderHook(() => useMockupOpenRequest());
    const stale = result.current!.nonce;
    act(() => requestMockupOpen("/work/mockups/b.html"));
    expect(consumeMockupOpenRequest(stale)).toBe(false);
    expect(result.current?.path).toBe("/work/mockups/b.html");
    act(() => {
      consumeMockupOpenRequest(result.current!.nonce);
    });
  });
});
