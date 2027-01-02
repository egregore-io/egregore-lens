// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeArchivedThreadsPage } from "./ArchivedThreadsPage";
import { NexusUi } from "../runtime";
import type { PluginContext } from "../plugin-api";

afterEach(() => {
  cleanup();
});

function fakeCtx() {
  const kv = new Map<string, unknown>([
    ["archivedThreads", ["core-leads", "stale-room"]],
  ]);
  const openSurface = vi.fn();
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    nav: { openSurface },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T,>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    backend: {
      invoke: vi.fn(async (verb: string, args?: unknown) => {
        if (verb === "status") {
          return { configured: true, connected: true, gatewayUrl: "http://g" };
        }
        if (verb === "threads") {
          return {
            threads: [
              {
                name: "core-leads",
                members: ["principal", "integrator"],
                lastAt: 1000,
              },
            ],
          };
        }
        if (verb === "members") return { members: [] };
        if (verb === "runtimes") return { runtimes: [] };
        if (verb === "delete_thread") return { deleted: (args as { name: string }).name };
        throw new Error(`unexpected verb ${verb}`);
      }),
    },
    fail: vi.fn(),
    events: { on: () => () => {} },
  } as unknown as PluginContext;
  return { ctx, kv, openSurface };
}

describe("ArchivedThreadsPage", () => {
  it("renders archived threads from plugin storage joined to the live registry", async () => {
    const { ctx } = fakeCtx();
    const ui = new NexusUi(ctx);
    const Page = makeArchivedThreadsPage(ui);

    render(<Page params={{}} updateParams={() => {}} active />);

    expect(await screen.findByText("core-leads")).toBeTruthy();
    expect(screen.getByText("2 members")).toBeTruthy();
    expect(screen.getByText("stale-room")).toBeTruthy();
    expect(screen.getByText("Not in registry")).toBeTruthy();
  });

  it("opens live archived threads and unarchives them locally", async () => {
    const { ctx, kv, openSurface } = fakeCtx();
    const ui = new NexusUi(ctx);
    const Page = makeArchivedThreadsPage(ui);

    render(<Page params={{}} updateParams={() => {}} active />);

    await screen.findByText("core-leads");
    fireEvent.click(screen.getByRole("button", { name: "Open core-leads" }));
    expect(openSurface).toHaveBeenCalledWith(
      "nexus-conversation",
      { mode: "thread", target: "core-leads", gatewayUrl: "http://g" },
      expect.objectContaining({
        title: "# core-leads",
        chatBinding: expect.objectContaining({
          resolverId: "lens.nexus.conversation",
          target: { mode: "thread", gatewayUrl: "http://g", target: "core-leads" },
        }),
      }),
      // C16: openConversation now self-declares its own context (4th arg).
      { subject: { kind: "lens.plugins.nexus.thread", id: "core-leads", label: "core-leads" }, purpose: "lens.auxiliary" },
    );

    fireEvent.click(screen.getByRole("button", { name: "Unarchive core-leads" }));
    await waitFor(() =>
      expect(kv.get("archivedThreads")).toEqual(["stale-room"]),
    );
  });

  it("removes stale archive records without opening or deleting gateway threads", async () => {
    const { ctx, kv } = fakeCtx();
    const ui = new NexusUi(ctx);
    const Page = makeArchivedThreadsPage(ui);

    render(<Page params={{}} updateParams={() => {}} active />);

    await screen.findByText("stale-room");
    fireEvent.click(
      screen.getByRole("button", { name: "Remove stale-room from archive" }),
    );

    await waitFor(() =>
      expect(kv.get("archivedThreads")).toEqual(["core-leads"]),
    );
    expect(ctx.backend.invoke).not.toHaveBeenCalledWith(
      "delete_thread",
      expect.anything(),
    );
  });

  it("deletes live archived threads through the gateway and removes their archive record", async () => {
    const { ctx, kv } = fakeCtx();
    const ui = new NexusUi(ctx);
    const Page = makeArchivedThreadsPage(ui);

    render(<Page params={{}} updateParams={() => {}} active />);

    await screen.findByText("core-leads");
    fireEvent.click(screen.getByRole("button", { name: "Delete core-leads" }));
    fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));

    await waitFor(() =>
      expect(ctx.backend.invoke).toHaveBeenCalledWith("delete_thread", {
        name: "core-leads",
      }),
    );
    await waitFor(() =>
      expect(kv.get("archivedThreads")).toEqual(["stale-room"]),
    );
  });

  it("returns focus to the Delete button when cancelling archived thread deletion", async () => {
    const { ctx } = fakeCtx();
    const ui = new NexusUi(ctx);
    const Page = makeArchivedThreadsPage(ui);

    render(<Page params={{}} updateParams={() => {}} active />);

    await screen.findByText("core-leads");
    const deleteBtn = screen.getByRole("button", { name: "Delete core-leads" });
    fireEvent.click(deleteBtn);
    expect(screen.getByRole("dialog")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(document.activeElement).toBe(deleteBtn);
  });
});
