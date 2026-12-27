// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AwaitedAnswers, nexusReportsTurn, useAwaitedAnswer } from "./awaitedAnswers";
import { FREE_LIMIT, ownedTurn } from "./refusal.fixtures";
import { NexusSessionStreamStore } from "./sessionStreamStore";

it("counts no turn after a failure, though the roster still says so, and waits for no answer to it", () => {
  const stream = new NexusSessionStreamStore();
  const member = { presence: "busy", sessionId: "session", turnActive: true } as const;
  const answers = new AwaitedAnswers();
  const { opens, ends } = ownedTurn("lane", FREE_LIMIT);
  answers.begin("lane", "message", 0, false);
  stream.applyBatch(opens);
  answers.observe(stream);
  expect(nexusReportsTurn(stream.getSnapshot("lane"), member)).toBe(true);
  expect(answers.get("lane")).toBeTruthy();
  stream.applyBatch(ends);
  answers.observe(stream);
  expect(stream.getSnapshot("lane").observation?.state).toBe("unknown");
  expect(nexusReportsTurn(stream.getSnapshot("lane"), member)).toBe(false);
  expect(answers.get("lane")).toBeUndefined();
  stream.applyBatch(ownedTurn("lane").opens);
  expect(nexusReportsTurn(stream.getSnapshot("lane"), member)).toBe(true);
});

afterEach(() => { vi.useRealTimers(); });

function waiting() {
  vi.useFakeTimers();
  const stream = new NexusSessionStreamStore();
  stream.bindRuntimeSession("lane", "session");
  const answers = new AwaitedAnswers();
  answers.begin("lane", "message", 0, false);
  const hook = renderHook(() => useAwaitedAnswer(answers, "lane", false));
  const command = (state: string) => {
    stream.apply({ session: "lane", runtimeSessionId: "session", op: "queue_transition", queueSequence: 1, correlationCurrent: true, command: {
      commandId: "command", clientMessageId: "message", sessionId: "session", text: "hello", state, sequence: 1, revision: 1,
      createdAt: Date.now(), correlationOwned: true } } as never);
    act(() => answers.observe(stream));
  };
  const later = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  return { stream, answers, command, later, waits: () => hook.result.current !== null };
}

it.each(["queued", "claimed", "started"])("waits on for an answer to a message Nexus calls %s", (state) => {
  const { command, later, waits } = waiting();
  command(state);
  later(600_000);
  expect(waits()).toBe(true);
});

it("stops waiting for a message that Nexus never took, or that failed", () => {
  const unknown = waiting();
  unknown.later(31_000);
  expect(unknown.waits()).toBe(false);
  const failed = waiting();
  failed.command("failed");
  expect(failed.waits()).toBe(false);
});

it("stops waiting once an answer came, also from a program that reports no turn", () => {
  const { stream, answers, command, later, waits } = waiting();
  command("started");
  later(1_000);
  stream.apply({ session: "lane", runtimeSessionId: "session", op: "upsert", row: {
    id: "answer", key: "answer", role: "assistant", text: "Done.", when: Date.now() } } as never);
  act(() => answers.observe(stream));
  expect(waits()).toBe(true);
  later(4_000);
  expect(waits()).toBe(false);
});
