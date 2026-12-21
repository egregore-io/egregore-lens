// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "../plugin-api";
import { invalidateAutoApproveCache, WARM_UI_CACHE_TTL_MS } from "../warmUiCache";
import { AgentAutoApprove } from "./AgentAutoApprove";

afterEach(cleanup);

it("loads the agent's saved preference from Gateway and sends both changes to the captured lane", async () => {
  const scope = { gatewayUrl: "http://127.0.0.1:2", agentId: "estimator", sessionId: "s_fixture" };
  const invoke = vi.fn()
    .mockResolvedValueOnce({ enabled: false, revision: 0 })
    .mockResolvedValueOnce({ enabled: true, revision: 0 })
    .mockResolvedValueOnce({ enabled: false, revision: 0 });
  const ctx = { backend: { invoke } } as unknown as PluginContext;
  render(<AgentAutoApprove scope={scope} ctx={ctx} />);
  const toggle = await screen.findByRole<HTMLInputElement>("switch", { name: "Auto-approve permission requests" });
  expect(toggle.checked).toBe(false);
  expect(invoke).toHaveBeenNthCalledWith(1, "agent_auto_approve_get", scope, { read: true });

  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.checked).toBe(true));
  expect(invoke).toHaveBeenNthCalledWith(2, "agent_auto_approve_set", { ...scope, enabled: true, revision: 0 });

  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.checked).toBe(false));
  expect(invoke).toHaveBeenNthCalledWith(3, "agent_auto_approve_set", { ...scope, enabled: false, revision: 0 });
});

it("reflects a backend authority reset without remounting the lane", async () => {
  const scope = { gatewayUrl: "http://127.0.0.1:2", agentId: "estimator", sessionId: "s_fixture" };
  const invoke = vi.fn().mockResolvedValueOnce({ enabled: true, revision: 0 })
    .mockResolvedValueOnce({ enabled: false, revision: 1 });
  let receive: (event: unknown) => void = () => {};
  const ctx = { backend: { invoke }, events: {
    on: (_stream: string, listener: (event: unknown) => void) => {
      receive = listener;
      return () => {};
    },
  } } as unknown as PluginContext;
  render(<AgentAutoApprove scope={scope} ctx={ctx} />);
  const toggle = await screen.findByRole<HTMLInputElement>("switch");
  expect(toggle.checked).toBe(true);
  act(() => receive({ kind: "auto-approve-reset", revision: 1 }));
  expect((await screen.findByRole<HTMLInputElement>("switch")).checked).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("ignores a pre-reset toggle reply and uses the new authority revision on a fresh click", async () => {
  const scope = { gatewayUrl: "http://127.0.0.1:2", agentId: "estimator", sessionId: "s_fixture" };
  let finishOldWrite!: (state: { enabled: boolean; revision: number }) => void;
  const oldWrite = new Promise<{ enabled: boolean; revision: number }>((resolve) => {
    finishOldWrite = resolve;
  });
  const invoke = vi.fn()
    .mockResolvedValueOnce({ enabled: false, revision: 1 })
    .mockReturnValueOnce(oldWrite)
    .mockResolvedValueOnce({ enabled: false, revision: 2 })
    .mockResolvedValueOnce({ enabled: true, revision: 2 });
  let receive: (event: unknown) => void = () => {};
  const ctx = { backend: { invoke }, events: {
    on: (_stream: string, listener: (event: unknown) => void) => {
      receive = listener;
      return () => {};
    },
  } } as unknown as PluginContext;
  render(<AgentAutoApprove scope={scope} ctx={ctx} />);
  const toggle = await screen.findByRole<HTMLInputElement>("switch");
  fireEvent.click(toggle);
  expect(toggle.disabled).toBe(true);

  act(() => receive({ kind: "auto-approve-reset", revision: 2 }));
  await act(async () => finishOldWrite({ enabled: true, revision: 1 }));
  const fresh = await screen.findByRole<HTMLInputElement>("switch");
  expect(fresh.checked).toBe(false);
  expect(fresh.disabled).toBe(false);

  fireEvent.click(fresh);
  await waitFor(() => expect(fresh.checked).toBe(true));
  expect(invoke).toHaveBeenLastCalledWith("agent_auto_approve_set", { ...scope, enabled: true, revision: 2 });
});

it("renders as a settings control (never an .nx-banner) and is absent from Conversation chat banners", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const scope = { gatewayUrl: "http://127.0.0.1:2", agentId: "estimator", sessionId: "s_fixture" };
  const invoke = vi.fn().mockResolvedValue({ enabled: false, revision: 0 });
  const ctx = { backend: { invoke } } as unknown as PluginContext;
  const { container } = render(<AgentAutoApprove scope={scope} ctx={ctx} />);
  await screen.findByRole("switch", { name: "Auto-approve permission requests" });
  expect(container.querySelector(".nx-banner")).toBeNull();
  expect(container.querySelector(".nx-auto-approve-setting")).not.toBeNull();

  const convSource = fs.readFileSync(
    path.resolve(__dirname, "./Conversation.tsx"),
    "utf8",
  );
  expect(convSource).not.toContain("<AgentAutoApprove");
  expect(convSource).toContain('allowMentions={mode !== "session"}');

  const chatSurfaceSource = fs.readFileSync(
    path.resolve(__dirname, "../../../../src/ui/features/chat/ChatSurface.tsx"),
    "utf8",
  );
  expect(chatSurfaceSource).toContain("<Composer allowMentions={false}");
});

// the tab card's auto-approve row states.
const AUTO_APPROVE_SCOPE = { gatewayUrl: "http://127.0.0.1:2", agentId: "coordinator", sessionId: "s_fixture" };

it("the supported state shows the switch with a visible label beside it", async () => {
  const invoke = vi.fn().mockResolvedValue({ enabled: true, revision: 0 });
  const ctx = { backend: { invoke } } as unknown as PluginContext;
  const { container } = render(<AgentAutoApprove scope={AUTO_APPROVE_SCOPE} ctx={ctx} />);
  const toggle = await screen.findByRole<HTMLInputElement>("switch", { name: "Auto-approve permission requests" });
  expect(toggle.checked).toBe(true);
  expect(toggle.disabled).toBe(false);
  const row = toggle.closest(".nx-auto-approve-label");
  expect(row?.querySelector(".nx-agent-setting-text")?.textContent).toBe("Auto-approve permission requests");
  expect(container.querySelector("[role=status]")).toBeNull();
});

it("an agent on another node shows a muted reason and never calls the local Gateway", async () => {
  const invoke = vi.fn();
  const ctx = { backend: { invoke } } as unknown as PluginContext;
  render(<AgentAutoApprove scope={{ ...AUTO_APPROVE_SCOPE, node: "peer" }} ctx={ctx} />);
  const note = await screen.findByRole("status");
  expect(note.textContent).toBe("Not available for agents on another machine");
  expect(note.className).toBe("nx-auto-approve-note");
  expect(note.getAttribute("data-issue")).toBe("unsupported");
  expect(screen.queryByRole("switch")).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

it("a real Gateway failure shows an honest error, not a dead switch", async () => {
  const invoke = vi.fn().mockRejectedValue(new Error("Gateway auto-approve policy unavailable"));
  const ctx = { backend: { invoke } } as unknown as PluginContext;
  render(<AgentAutoApprove scope={AUTO_APPROVE_SCOPE} ctx={ctx} />);
  const error = await screen.findByRole("status");
  expect(error.textContent).toBe("Could not read the auto-approve setting on the Gateway");
  expect(error.className).toBe("nx-auto-approve-error");
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByText("Auto-approve permission requests")).toBeTruthy();
});

it("a 403 names the refusal", async () => {
  const invoke = vi.fn().mockRejectedValue(new Error("permissions_forbidden: Gateway denied permissions (403)"));
  const ctx = { backend: { invoke } } as unknown as PluginContext;
  render(<AgentAutoApprove scope={AUTO_APPROVE_SCOPE} ctx={ctx} />);
  const error = await screen.findByRole("status");
  expect(error.textContent).toBe("Gateway refused access to the auto-approve setting");
  expect(error.getAttribute("data-issue")).toBe("forbidden");
});

it("reuses cached auto-approve setting on return switch without re-fetching until reset", async () => {
  const scope = { gatewayUrl: "http://127.0.0.1:2", agentId: "estimator", sessionId: "s_cache" };
  const invoke = vi.fn()
    .mockResolvedValueOnce({ enabled: true, revision: 3 })
    .mockResolvedValueOnce({ enabled: false, revision: 4 });
  const listeners = new Set<(event: unknown) => void>();
  const ctx = {
    backend: { invoke },
    events: {
      on: (_stream: string, listener: (event: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } as unknown as PluginContext;

  const first = render(<AgentAutoApprove scope={scope} ctx={ctx} />);
  expect((await screen.findByRole<HTMLInputElement>("switch")).checked).toBe(true);
  expect(invoke).toHaveBeenCalledTimes(1);
  first.unmount();

  // Remounting the same scope uses the warm cache with 0 RPCs.
  const second = render(<AgentAutoApprove scope={scope} ctx={ctx} />);
  expect(screen.getByRole<HTMLInputElement>("switch").checked).toBe(true);
  expect(invoke).toHaveBeenCalledTimes(1);
  second.unmount();

  // An auto-approve-reset event while unmounted invalidates the cache so the next mount re-reads.
  act(() => {
    for (const listener of listeners) listener({ kind: "auto-approve-reset", revision: 4 });
  });
  const third = render(<AgentAutoApprove scope={scope} ctx={ctx} />);
  expect((await screen.findByRole<HTMLInputElement>("switch")).checked).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(2);
  third.unmount();

  // External Gateway permissions/agent-metadata push invalidates the cache immediately.
  invoke.mockResolvedValueOnce({ enabled: true, revision: 5 });
  act(() => {
    invalidateAutoApproveCache(ctx);
  });
  const fourth = render(<AgentAutoApprove scope={scope} ctx={ctx} />);
  expect((await screen.findByRole<HTMLInputElement>("switch")).checked).toBe(true);
  expect(invoke).toHaveBeenCalledTimes(3);
  fourth.unmount();

  // After WARM_UI_CACHE_TTL_MS expires, remount paints cached immediately and revalidates in background.
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + WARM_UI_CACHE_TTL_MS + 100);
  try {
    invoke.mockResolvedValueOnce({ enabled: false, revision: 6 });
    render(<AgentAutoApprove scope={scope} ctx={ctx} />);
    expect((await screen.findByRole<HTMLInputElement>("switch")).checked).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(4);
  } finally {
    nowSpy.mockRestore();
  }
});
