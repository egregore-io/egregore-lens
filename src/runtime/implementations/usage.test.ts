import { expect, it, vi } from "vitest";
import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { usageTransport } from "./usage";

vi.mock("@/runtime/transports/nativeBackend", () => ({ invokeBackend: vi.fn(async () => ({})) }));

it("keeps vendor sign-in, cancellation, key connection and confirmed reset on their own scoped wires", async () => {
  await usageTransport.addAccount("codex");
  await usageTransport.beginSignIn("claude", 2);
  await usageTransport.completeSignIn("claude", 2, "flow");
  await usageTransport.cancelSignIn("claude", 2, "flow");
  await usageTransport.connectKey("glm", 3, "fixture-key");
  await usageTransport.redeemReset(4, "revision", "fixture-request");
  await usageTransport.removeAccount("codex", 4, "confirmed-version");
  await usageTransport.removeAccount("glm", 2, null);
  expect(vi.mocked(invokeBackend).mock.calls).toEqual([
    ["usage.add_account", {provider: "codex"}],
    ["usage.begin_sign_in", {provider: "claude", slot: 2}],
    ["usage.complete_sign_in", {provider: "claude", slot: 2, login_id: "flow"}],
    ["usage.cancel_sign_in", {provider: "claude", slot: 2, login_id: "flow"}],
    ["usage.connect_key", {provider: "glm", slot: 3, api_key: "fixture-key"}],
    ["usage.redeem_reset", {slot: 4, account_version: "revision", request_id: "fixture-request", confirmed: true}],
    ["usage.remove_account", {provider: "codex", slot: 4, account_version: "confirmed-version"}],
    ["usage.remove_account", {provider: "glm", slot: 2, account_version: null}],
  ]);
});

it("queries usage.active_agents and preserves available vs unavailable states including malformed and failed reads", async () => {
  const mocked = vi.mocked(invokeBackend);
  mocked.mockReset();
  mocked.mockResolvedValueOnce({
    status: "available",
    agents: [{ name: "quartz", agentId: "a_quartz", sessionId: "s_quartz", presence: "online", project: "lens" }],
  });
  await expect(usageTransport.listActiveAgents("claude")).resolves.toEqual({
    status: "available",
    agents: [{ name: "quartz", agentId: "a_quartz", sessionId: "s_quartz", presence: "online", project: "lens" }],
  });
  expect(mocked).toHaveBeenCalledWith("usage.active_agents", { provider: "claude" });

  mocked.mockResolvedValueOnce({ status: "available", agents: [] });
  await expect(usageTransport.listActiveAgents("claude")).resolves.toEqual({ status: "available", agents: [] });

  mocked.mockResolvedValueOnce({ status: "unavailable", reason: "gateway_unavailable", agents: [] });
  await expect(usageTransport.listActiveAgents("claude")).resolves.toEqual({
    status: "unavailable",
    reason: "gateway_unavailable",
    agents: [],
  });

  // Malformed responses (missing status, null, or invalid row) never collapse into available empty.
  for (const malformed of [{ agents: [] }, null, { status: "available", agents: [{ name: "", presence: "online" }] }]) {
    mocked.mockResolvedValueOnce(malformed);
    await expect(usageTransport.listActiveAgents("claude")).resolves.toEqual({
      status: "unavailable",
      reason: "invalid_response",
      agents: [],
    });
  }

  mocked.mockRejectedValueOnce(new Error("offline"));
  await expect(usageTransport.listActiveAgents("claude")).resolves.toEqual({
    status: "unavailable",
    reason: "request_failed",
    agents: [],
  });
});
