// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "../plugin-api";
import { AgentAutoApprove } from "./AgentAutoApprove";

afterEach(cleanup);

it("loads the agent's saved preference from Gateway and sends both changes to the captured lane", async () => {
  const scope = { gatewayUrl: "http://127.0.0.1:2", agentId: "kernel", sessionId: "s_fixture", node: "fixture" };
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
  const scope = { gatewayUrl: "http://127.0.0.1:2", agentId: "kernel", sessionId: "s_fixture" };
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
  const scope = { gatewayUrl: "http://127.0.0.1:2", agentId: "kernel", sessionId: "s_fixture" };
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
  const scope = { gatewayUrl: "http://127.0.0.1:2", agentId: "kernel", sessionId: "s_fixture" };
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
