// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BriefModelMenu } from "./BriefModelMenu";
import { createNexusSessionModelProfile } from "./chatContract";
import type { NexusMember } from "./model";
import type { NexusUi } from "./runtime";

vi.mock("./chatContract", () => ({ createNexusSessionModelProfile: vi.fn() }));
vi.mock("./useRuntimeSnapshot", () => ({ useRuntimeSnapshot: () => ({ phase: "ready" }) }));

const setModel = vi.fn(async (_choice: unknown) => {});
const select = vi.fn(async (_value: string) => {});
const listModelGroups = vi.fn(async () => []);

function profile(over: object = {}) {
  vi.mocked(createNexusSessionModelProfile).mockReturnValue({
    presentation: { readOnly: false },
    activeModel: { provider: "large", reasoningEffort: "high" },
    modelGroups: [
      { provider: "large", available: true, models: [{ id: "large", label: "Large", model: "large", catalogOffer: "offer-large" }] },
      { provider: "small", available: true, models: [{ id: "small", label: "Small", model: "small", catalogOffer: "offer-small" }] },
    ],
    modelOptions: { controls: [{ id: "effort", label: "Reasoning", role: "reasoning", current: "high", select,
      choices: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] },
    listModelGroups, setModel, ...over,
  } as never);
}

const member = { agentId: "agent-harbor", sessionId: "sess-harbor", name: "Harbor", agent: "claude" } as NexusMember;
const models = {};
const ui = {
  ctx: {}, store: { getSnapshot: () => ({ status: { connected: true, gatewayUrl: "http://local-test" }, sourceEpoch: 1 }) },
  sessionModels: { subscribe: () => () => {} }, sessionModelSnapshot: () => models,
} as unknown as NexusUi;

beforeEach(() => profile());
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("gives this session the model that was pressed, with the offer it was shown", async () => {
  const onClose = vi.fn();
  render(<BriefModelMenu ui={ui} member={member} choose="model" onClose={onClose} />);
  expect((screen.getByRole("button", { name: /Large/ }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Small" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(setModel).toHaveBeenCalledWith({ provider: "small", reasoningEffort: "high", catalogOffer: "offer-small" });
});

it("changes how much it thinks", async () => {
  render(<BriefModelMenu ui={ui} member={member} choose="effort" onClose={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "Low" }));
  await waitFor(() => expect(select).toHaveBeenCalledWith("low"));
});

it("says why nothing can be chosen, and what went wrong", async () => {
  profile({ presentation: { readOnly: true, readOnlyReason: "This program does not let Lens change it." } });
  const { unmount } = render(<BriefModelMenu ui={ui} member={member} choose="model" onClose={() => {}} />);
  expect(screen.getByText("This program does not let Lens change it.")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Small" }) as HTMLButtonElement).disabled).toBe(true);
  unmount();
  profile();
  setModel.mockRejectedValueOnce(new Error("The offer has changed."));
  const onClose = vi.fn();
  render(<BriefModelMenu ui={ui} member={member} choose="model" onClose={onClose} />);
  fireEvent.click(screen.getByRole("button", { name: "Small" }));
  expect((await screen.findByRole("alert")).textContent).toBe("The offer has changed.");
  expect(onClose).not.toHaveBeenCalled();
});
