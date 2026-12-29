// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LoopsPage } from "./LoopsPage";
import { resetLoopsCacheForTest, type LoopRow } from "./loopsApi";

const SAMPLE_SHA = "a".repeat(64);

const loop = (changes: Partial<LoopRow>): LoopRow => ({
  name: "Nightly check", id: "nightly", kind: "script", command: "true", target: null, delivery: "quiet",
  schedule: "hourly", enabled: true, made_by: "builder", project: null, scheduler: "in-process", unit: null,
  origin: "managed", result: null, last_run: null, next_run: null, attention: null, changed_at: null,
  program_sha256: SAMPLE_SHA,
  authority: "plain", authority_reason: "It was edited after it was registered", ...changes,
});

function open(row: LoopRow, receipt: Record<string, unknown>) {
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "loops_list") return { loops: [row], candidates: [], scheduler: "in-process", companion_ready: true };
    if (verb === "loops_history") return { entries: [] };
    if (verb === "loops_register") return receipt;
    return {};
  });
  render(<LoopsPage backend={{ invoke } as never} />);
  return invoke;
}

beforeEach(() => resetLoopsCacheForTest());
afterEach(cleanup);

it("shows who made a loop, why it has no authority, and registers it pinned to the displayed revision", async () => {
  const invoke = open(loop({}), { id: "nightly", authority: "registered" });
  expect((await screen.findAllByText("Plain system")).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "Inspect Nightly check" }));
  expect(await screen.findByText("builder")).toBeTruthy();
  expect(screen.getByText(/It was edited after it was registered/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Register with my authority" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("loops_register", { loopId: "nightly", expectedSha256: SAMPLE_SHA }));
  expect(await screen.findByText("Nightly check now runs with your authority.")).toBeTruthy();
});

it("disables registration when the displayed loop has no program revision hash", async () => {
  const invoke = open(loop({ program_sha256: null }), { id: "nightly", authority: "registered" });
  fireEvent.click(await screen.findByRole("button", { name: "Inspect Nightly check" }));
  const btn = await screen.findByRole("button", { name: "Register with my authority" });
  expect((btn as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(btn);
  expect(invoke).not.toHaveBeenCalledWith("loops_register", expect.anything());
});

it("says why registering did not work", async () => {
  open(loop({ authority_reason: null }), {
    id: "nightly", authority: "plain",
    authority_reason: "Not registered: operator key not unlocked in this login session",
  });
  fireEvent.click(await screen.findByRole("button", { name: "Inspect Nightly check" }));
  fireEvent.click(await screen.findByRole("button", { name: "Register with my authority" }));
  expect(await screen.findByText(/operator key not unlocked/)).toBeTruthy();
});

it("offers no registration for a loop that already has it", async () => {
  open(loop({ authority: "registered", authority_reason: null, made_by: "Unknown" }), {});
  fireEvent.click(await screen.findByRole("button", { name: "Inspect Nightly check" }));
  expect(await screen.findByText("Not recorded")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Register with my authority" })).toBeNull();
});
