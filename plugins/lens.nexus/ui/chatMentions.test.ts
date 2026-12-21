import { expect, it, vi } from "vitest";
import { afterChatAccepted } from "./chatMentions";
import type { NexusUi } from "./runtime";

function fixture() {
  const snapshot = {
    status: { gatewayUrl: "gw", connected: true, sourceGeneration: "one" },
    errors: {}, threads: [{ name: "team", members: ["Approver"] }],
    members: ["Approver", "Implementer", "Collaborator", "collaborator"].map((name, i) => ({ name, agentId: String(i), kind: "agent", agent: "codex" })),
  };
  const send = vi.fn(), fail = vi.fn();
  const ui = { store: { getSnapshot: () => ({ ...snapshot }) }, send, ctx: { fail } } as unknown as NexusUi;
  return { ui, snapshot, send, fail };
}

it.each(["dm", "thread"] as const)("%s covers its members; only the mentioned non-member receives one additional DM", async mode => {
  const { ui, send, fail } = fixture();
  const text = "mail@Implementer @approver @Implementer (@implementer) @collaborator @missing";
  await afterChatAccepted(ui, mode, mode === "dm" ? "Approver" : "team", text)();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith("dm", "Implementer", text, {
    dmRecipient: { target: "Implementer", agentId: "1", gatewayUrl: "gw", node: null },
  });
  expect(fail.mock.calls[0]?.[1].message).toMatch(/collaborator.*more than one.*missing.*isn't a live agent/i);
});

it("does not route through a replacement Gateway authority after acceptance", async () => {
  const { ui, snapshot, send } = fixture();
  const notify = afterChatAccepted(ui, "thread", "team", "@Implementer");
  snapshot.status = { ...snapshot.status, sourceGeneration: "two" };
  await notify();
  expect(send).not.toHaveBeenCalled();
});
