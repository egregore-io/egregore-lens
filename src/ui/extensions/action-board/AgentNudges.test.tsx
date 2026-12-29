// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AgentNudges } from "./AgentNudges";

const api = vi.hoisted(() => ({ getNudgePause: vi.fn(), setNudgePause: vi.fn() }));
vi.mock("../../../runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../runtime")>()),
  useLensRuntimeOptional: () => ({ actionItems: api }),
}));
vi.mock("./actionBoardStore", () => ({
  currentBoardVisit: () => ({ door: api, generation: 1 }),
  isBoardVisitCurrent: () => true,
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const state = { agentId: "bot", paused: false, untilMs: null };

it("does not overwrite a confirmed agent pause with a late focus refresh", async () => {
  let release!: () => void;
  api.getNudgePause.mockResolvedValueOnce(state).mockReturnValueOnce(new Promise(resolve => {
    release = () => resolve(state);
  }));
  api.setNudgePause.mockResolvedValue({ ...state, ok: true, paused: true });
  await act(async () => { render(<AgentNudges agentId="bot" />); });
  fireEvent.focus(window);
  fireEvent.click(screen.getByRole("button"));
  await screen.findByText("Resume idle nudges for Agent without a name");
  await act(async () => release());
  expect(screen.getByText("Resume idle nudges for Agent without a name")).toBeTruthy();
  expect(api.setNudgePause).toHaveBeenCalledExactlyOnceWith({ agentId: "bot", paused: true });
});

it("leaves a refusal visible until retry", async () => {
  api.getNudgePause.mockResolvedValue(state);
  api.setNudgePause.mockResolvedValue({ ok: false });
  await act(async () => { render(<AgentNudges agentId="bot" />); });
  fireEvent.click(screen.getByRole("button"));
  await screen.findByRole("alert");
  expect(api.getNudgePause).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("Retry"));
  await screen.findByText("Pause idle nudges for Agent without a name");
});
