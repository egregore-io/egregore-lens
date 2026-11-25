// @vitest-environment jsdom
// Lens reviewer P1 (performance), 2026-11-25: every chip subscribed to one
// global revision, so 40 chips rendered 1,640 times (each answer re-rendered
// all of them): quadratic. A chip re-renders only when ITS entry changes,
// so total renders rise linearly with the number of chips; and the cache is
// bounded (count and bytes) with large peek payloads dropped on close.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { TicketChip } from "./kindChips";
import * as data from "./referenceData";

const task = (ref: string) => ({ id: ref, ref, title: ref, description: "", status: "todo", assignee: { type: "profile", id: "" }, project: "", egregoreProjectId: "", updatedAt: 0 });

beforeEach(() => {
  data.resetReferenceDataForTests();
  installLensRuntime(createTestRuntime({
    projects: {
      // Each answer arrives on its own tick, as IPC answers do.
      lookupRef: (ref: string) => new Promise((resolve) => setTimeout(() => resolve({ ref, kind: "task", task: task(ref) }), Number(ref.slice(2)) % 7)),
    },
  } as never));
});

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

async function rendersFor(count: number): Promise<number> {
  let renders = 0;
  const onRender = () => { renders += 1; };
  const view = render(
    <div>
      {Array.from({ length: count }, (_, index) => (
        <Profiler key={index} id={`c${index}`} onRender={onRender}>
          <TicketChip alias={`T-${index + 1}`} />
        </Profiler>
      ))}
    </div>,
  );
  await waitFor(() => expect(view.container.querySelectorAll('[data-chip-state="loading"]').length).toBe(0), { timeout: 10_000 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  return renders;
}

describe("chips re-render only for their own data", () => {
  it("renders rise linearly with the number of chips (40 and 500)", async () => {
    const forty = await rendersFor(40);
    cleanup();
    data.resetReferenceDataForTests();
    const fiveHundred = await rendersFor(500);
    // A chip renders when mounted and when its own answer arrives: a small constant each.
    expect(forty).toBeLessThanOrEqual(40 * 4);
    expect(fiveHundred).toBeLessThanOrEqual(500 * 4);
    expect(fiveHundred / 500).toBeLessThanOrEqual((forty / 40) * 1.5);
  }, 30_000);
});

describe("the cache is bounded", () => {
  it("never holds more than its count and byte bounds, however many answers arrive", async () => {
    const big = "x".repeat(40_000);
    for (let index = 0; index < 1_000; index += 1) {
      const release = data.acquireReferenceData(`test:${index}`, async () => ({ status: "ready", data: big }));
      release();
    }
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const stats = data.referenceCacheStats();
    expect(stats.entries).toBeLessThanOrEqual(data.REFERENCE_CACHE_MAX_ENTRIES);
    expect(stats.bytes).toBeLessThanOrEqual(data.REFERENCE_CACHE_MAX_BYTES);
  });

  it("a large peek payload is dropped when its peek closes; a small one stays cached", async () => {
    const large = data.acquireReferenceData("filepeek:large", async () => ({ status: "ready", data: "y".repeat(100_000) }), { abortOnRelease: true });
    const small = data.acquireReferenceData("filepeek:small", async () => ({ status: "ready", data: "five lines" }), { abortOnRelease: true });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(data.readReferenceData("filepeek:large")).not.toBeNull();
    large();
    small();
    expect(data.readReferenceData("filepeek:large")).toBeNull();
    expect(data.readReferenceData("filepeek:small")).not.toBeNull();
  });
});
