// @vitest-environment jsdom
/** A window that stops its feeds must leave nothing behind, whatever its subscriptions are doing at that moment. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listen = vi.fn();
const send = vi.fn();
vi.mock("../transports/nativeEvents", () => ({ nativeListen: (...args: unknown[]) => listen(...args) }));
vi.mock("../transports/nativeBackend", () => ({ invokeBackend: (...args: unknown[]) => send(...args) }));

import { BackendTimeoutError } from "@/lib/backendTimeout";
import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_COMMENT_THREADS_REFRESH_EVENT,
  LENS_NEEDS_YOU_REFRESH_EVENT,
  LENS_PROJECTS_REFRESH_EVENT,
} from "@/lib/protocol";
import { subscribeBoardLane } from "./boardLane";
import { subscribeCoreNoticeLanes } from "./coreLanes";

const EVENTS = [LENS_ACTION_ITEMS_REFRESH_EVENT, LENS_COMMENT_THREADS_REFRESH_EVENT, LENS_NEEDS_YOU_REFRESH_EVENT, LENS_PROJECTS_REFRESH_EVENT];
const asked = (command = "lanes.subscribe") => send.mock.calls.filter(([name]) => name === command).length;

describe.each([["the board", subscribeBoardLane], ["the core notices", subscribeCoreNoticeLanes]] as const)("stopping %s", (_name, subscribe) => {
  const told = vi.fn();
  let answersAgain: Set<() => void>;
  beforeEach(() => {
    vi.useFakeTimers();
    for (const mock of [listen, send, told]) mock.mockReset();
    answersAgain = new Set();
    vi.stubGlobal("lensElectron", { onBridgeAnswers: (tell: () => void) => { answersAgain.add(tell); return () => answersAgain.delete(tell); } });
    for (const name of EVENTS) window.addEventListener(name, told);
  });
  afterEach(() => {
    for (const name of EVENTS) window.removeEventListener(name, told);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const later = async () => {
    for (const tell of [...answersAgain]) tell();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
  };

  it("before the listener is set up asks for nothing and removes the listener", async () => {
    const unlisten = vi.fn(), ready: Array<(stop: () => void) => void> = [];
    listen.mockImplementation(() => new Promise(resolve => ready.push(resolve)));
    send.mockResolvedValue({ ok: true, kind: "event", headSeq: 1 });
    const stop = subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(ready.length).toBeGreaterThan(0);
    stop();
    for (const resolve of ready) resolve(unlisten);
    await later();
    expect(send).not.toHaveBeenCalled();
    expect(unlisten).toHaveBeenCalledTimes(ready.length);
    expect(told).not.toHaveBeenCalled();
  });

  it("during a pause never asks again and catches up on nothing", async () => {
    const unlisten = vi.fn();
    listen.mockResolvedValue(unlisten);
    send.mockImplementation(async (command: string) => { if (command === "lanes.subscribe") throw new BackendTimeoutError(command, 35_000); });
    const stop = subscribe();
    await vi.advanceTimersByTimeAsync(100);
    const before = asked();
    expect(before).toBeGreaterThan(0);
    stop();
    await vi.advanceTimersByTimeAsync(0);
    send.mockResolvedValue({ ok: true, kind: "event", headSeq: 1 });
    await later();
    expect(asked()).toBe(before);
    expect(answersAgain.size).toBe(0);
    expect(unlisten).toHaveBeenCalledTimes(before);
    expect(told).not.toHaveBeenCalled();
  });

  it("during a request releases what the late answer opened, and catches up on nothing", async () => {
    const unlisten = vi.fn(), answers: Array<(ack: unknown) => void> = [];
    listen.mockResolvedValue(unlisten);
    send.mockImplementation((command: string) => command === "lanes.subscribe" ? new Promise(resolve => answers.push(resolve)) : Promise.resolve(undefined));
    const stop = subscribe();
    await vi.advanceTimersByTimeAsync(0);
    const before = asked();
    stop();
    await vi.advanceTimersByTimeAsync(0);
    const released = asked("lanes.unsubscribe");
    for (const answer of answers) answer({ ok: true, kind: "event", headSeq: 1 });
    await later();
    expect(asked()).toBe(before);
    // Once when it stopped, and once more because the backend opened it only now.
    expect(asked("lanes.unsubscribe")).toBe(released + before);
    expect(asked("sessions.open_controls")).toBe(0);
    expect(told).not.toHaveBeenCalled();
  });
});
