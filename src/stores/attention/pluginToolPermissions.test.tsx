// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LensRuntimeContract, PendingPluginToolPermissionRequest } from "@/runtime";
import { decodeAguiFrame } from "@/runtime/agui/types";
import { decodeRuntimeEvent } from "@/runtime/agui/runtimeEvents";
import { registerWaitingAgentSource, useWaitingAgentRequests } from "./index";
import {
  createPluginToolPermissionWaitingSource,
  ingestPluginToolPermissionRequested,
  ingestPluginToolPermissionResolved,
  projectIdFromToolScope,
  resetPluginToolPermissionsForTests,
} from "./pluginToolPermissions";
import { WaitingAgentGroup, WaitingAgentToast } from "@/ui/features/attention/WaitingAgentRequests";

function sampleRequest(
  overrides: Partial<PendingPluginToolPermissionRequest> = {},
): PendingPluginToolPermissionRequest {
  const now = Date.now();
  return {
    requestId: "tp_live_1",
    agentId: "agent-worker",
    agentName: "Worker",
    sessionId: "sess-1",
    origin: "local",
    pluginId: "lens.action-board",
    toolName: "action_board__update_item",
    title: "Update Action Item",
    description: "Update fields on an Action Board ticket.",
    effect: "write",
    resourceScope: "mcp:action_board/write/proj-a",
    argumentsPreview: '{"itemId":"T-1","title":"Ship fix"}',
    createdAtMs: now - 1_000,
    expiresAtMs: now + 60_000,
    ...overrides,
  };
}

function Harness() {
  const requests = useWaitingAgentRequests();
  return (
    <>
      <WaitingAgentToast requests={requests} onOpenRequest={vi.fn()} />
      <WaitingAgentGroup requests={requests} />
    </>
  );
}

afterEach(() => {
  cleanup();
  resetPluginToolPermissionsForTests();
  vi.useRealTimers();
});

describe("pluginToolPermissions HITL waiting source", () => {
  it("extracts projectId from scoped MCP resource strings and returns null for unscoped", () => {
    expect(projectIdFromToolScope("mcp:action_board/write/proj-a")).toBe("proj-a");
    expect(projectIdFromToolScope("mcp:action_board/write/_")).toBeNull();
    expect(projectIdFromToolScope("mcp:action_board/read")).toBeNull();
    expect(projectIdFromToolScope("other")).toBeNull();
  });

  it("decodes AG-UI plugin_tool_permission events and resolves Allow once via the existing HITL toast", async () => {
    const resolveToolPermission = vi.fn(async () => ({ ok: true }));
    const listPendingToolPermissions = vi.fn(async () => ({ requests: [] }));
    const runtime: Pick<LensRuntimeContract, "plugins"> = {
      plugins: {
        invokeInterop: vi.fn(),
        listPendingToolPermissions,
        resolveToolPermission,
      },
    };
    const source = createPluginToolPermissionWaitingSource(runtime, { pollIntervalMs: 0 });
    const unbind = registerWaitingAgentSource(source);
    try {
      render(<Harness />);
      expect(screen.queryByRole("status")).toBeNull();

      const req = sampleRequest();
      const rawFrame = `data: ${JSON.stringify({
        type: "CUSTOM",
        name: "plugin_tool_permission_requested",
        value: req,
      })}\n\n`;
      act(() => {
        for (const ev of decodeAguiFrame(rawFrame)) {
          const decoded = decodeRuntimeEvent(ev);
          if (decoded?.kind === "plugin_tool.permission_requested") {
            ingestPluginToolPermissionRequested(decoded.payload);
          }
        }
      });

      expect(screen.getByRole("status")).toBeTruthy();
      expect(screen.getAllByText(/Update Action Item/).length).toBeGreaterThan(0);

      fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
      await waitFor(() =>
        expect(resolveToolPermission).toHaveBeenCalledWith({
          requestId: "tp_live_1",
          decision: "allow",
          remember: "once",
        }),
      );
      await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    } finally {
      unbind();
    }
  });

  it("hydrates cross-process MCP pending permissions via polling and supports Deny and Always allow", async () => {
    const req1 = sampleRequest({ requestId: "tp_mcp_deny", title: "Delete Action Item", effect: "destructive" });
    const req2 = sampleRequest({ requestId: "tp_mcp_always", toolName: "action_board__create_item", title: "Create Action Item" });
    const resolveToolPermission = vi.fn(async () => ({ ok: true }));
    const listPendingToolPermissions = vi.fn(async () => ({ requests: [req1, req2] }));
    const runtime: Pick<LensRuntimeContract, "plugins"> = {
      plugins: {
        invokeInterop: vi.fn(),
        listPendingToolPermissions,
        resolveToolPermission,
      },
    };
    const source = createPluginToolPermissionWaitingSource(runtime, { pollIntervalMs: 0 });
    const unbind = registerWaitingAgentSource(source);
    try {
      render(<Harness />);
      await waitFor(() => expect(screen.getByRole("status")).toBeTruthy());

      // Open the row in Needs you and trigger "Always for <tool>"
      const group = screen.getByRole("region", { name: "Agents waiting" });
      const toggle = within(group).getByRole("button", { name: /Create Action Item/i });
      fireEvent.click(toggle);
      fireEvent.click(within(group).getByRole("button", { name: /Always for/i }));
      await waitFor(() =>
        expect(resolveToolPermission).toHaveBeenCalledWith({
          requestId: "tp_mcp_always",
          decision: "allow",
          remember: "always",
        }),
      );

      // Deny the remaining request inline on the toast
      fireEvent.click(screen.getByRole("button", { name: "Deny" }));
      await waitFor(() =>
        expect(resolveToolPermission).toHaveBeenCalledWith({
          requestId: "tp_mcp_deny",
          decision: "deny",
          remember: "once",
        }),
      );
      await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    } finally {
      unbind();
    }
  });

  it("removes resolved or already-expired requests cleanly", async () => {
    const now = Date.now();
    const expired = sampleRequest({ requestId: "tp_expired", expiresAtMs: now - 10 });
    const live = sampleRequest({ requestId: "tp_live_2", expiresAtMs: now + 60_000 });
    const runtime: Pick<LensRuntimeContract, "plugins"> = {
      plugins: {
        invokeInterop: vi.fn(),
        listPendingToolPermissions: vi.fn(async () => ({ requests: [expired, live] })),
        resolveToolPermission: vi.fn(async () => ({ ok: true })),
      },
    };
    const source = createPluginToolPermissionWaitingSource(runtime, { pollIntervalMs: 0 });
    const unbind = registerWaitingAgentSource(source);
    try {
      render(<Harness />);
      await waitFor(() => expect(screen.getByRole("status")).toBeTruthy());
      expect(source.getSnapshot().map((r) => r.control.id)).toEqual(["tp_live_2"]);

      act(() => {
        ingestPluginToolPermissionResolved({ requestId: "tp_live_2", decision: "deny" });
      });
      await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    } finally {
      unbind();
    }
  });
});
