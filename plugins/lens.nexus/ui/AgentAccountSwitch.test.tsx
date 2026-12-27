// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentAccountSwitch } from "./AgentAccountSwitch";
import type { NexusMember } from "./model";
import type { NexusUi } from "./runtime";

afterEach(cleanup);

const account = (id: string, label: string, harness: string, agents: string[]) => ({
  id, label, harness, profileMode: "isolated", status: "active", configVersion: 1, configDrifted: false, authRevision: 1,
  attachedIdentities: agents.map((agentId) => ({ agentId, name: agentId })),
  usage: { windows: [], observedAt: null, stale: false },
});

function setup(attach: () => Promise<unknown>, agent = "agy") {
  const invoke = vi.fn(async (command: string) => {
    if (command === "identity_attach_account") return attach();
    return { providerAvailable: true, accounts: [
      account("acc-now", "First login", "antigravity", ["agent-harbor"]),
      account("acc-other", "Second login", "antigravity", []),
      account("acc-foreign", "Of another program", "codex", []),
    ] };
  });
  const member = { agentId: "agent-harbor", name: "Harbor", agent, sessionId: "sess-harbor" } as NexusMember;
  const ui = {
    ctx: { backend: { invoke }, nav: { openSurface: vi.fn() }, fail: vi.fn() },
    store: { getSnapshot: () => ({ status: { gatewayUrl: "http://local-test" }, members: [member] }), subscribe: () => () => {} },
  } as unknown as NexusUi;
  const onChanged = vi.fn();
  const onClose = vi.fn();
  render(<AgentAccountSwitch ui={ui} member={member} onChanged={onChanged} onClose={onClose} />);
  return { invoke, onChanged, onClose };
}

// Nexus writes the program of an agent and of an account differently.
it.each(["agy", "antigravity"])("gives exactly this agent (%s) the account that was pressed, and offers only those of its program", async (agent) => {
  const { invoke, onChanged, onClose } = setup(async () => ({ ok: true }), agent);
  fireEvent.click(await screen.findByRole("button", { name: /Second login/ }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledWith("identity_attach_account", { agentId: "agent-harbor", accountId: "acc-other", replace: true });
  expect(onChanged).toHaveBeenCalledOnce();
  expect(screen.queryByText(/Of another program/)).toBeNull();
});

it("stays open and says so when Nexus refuses", async () => {
  const { onChanged, onClose } = setup(async () => { throw new Error("refused"); });
  fireEvent.click(await screen.findByRole("button", { name: /Second login/ }));
  await screen.findByRole("alert");
  expect(onChanged).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});
