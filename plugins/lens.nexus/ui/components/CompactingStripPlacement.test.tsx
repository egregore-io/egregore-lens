// @vitest-environment jsdom
// T-470 hand-check FAIL (t470-compacting-strip.png): the strip rendered as the first row of
// .nx-main, under the app's floating header. It now rides ChatPanel's header slot, which is
// pinned below the app header and whose height joins the transcript's top occlusion.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { CompactingStrip } from "./CompactingStrip";
import type { NexusLaneCompactionState } from "../sessionStreamStore";

afterEach(cleanup);

// jsdom has no ResizeObserver; ChatPanel only needs one to exist.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const active: NexusLaneCompactionState = {
  active: { operationId: "cmp-1", phase: "started", source: "claude", trigger: "auto", startedAt: 1 },
  lastCompleted: null,
};

it("pins the compacting strip in ChatPanel's header slot, below the app header", () => {
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "t470", scope: "primary", sessionId: "s" },
    transcript: { messages: [], rows: [] },
    composer: { submit: vi.fn() },
  });
  const { container } = render(
    <ChatPanel contract={contract} header={<CompactingStrip compaction={active} waitingCount={1} />} />,
  );
  const strip = screen.getByTestId("nexus-compacting-strip");
  const slot = container.querySelector(".lens-chat-panel-header") as HTMLElement;
  expect(slot).not.toBeNull();
  expect(slot.contains(strip)).toBe(true);
  // ChatPanel places the slot at the measured app-header height (48px fallback in jsdom).
  expect(slot.style.top).toBe("48px");
});

it("the Nexus conversation hands the strip to ChatPanel's header slot, not to .nx-main", () => {
  const source = readFileSync(resolve(process.cwd(), "plugins/lens.nexus/ui/components/Conversation.tsx"), "utf8");
  const main = source.slice(source.indexOf('className="nx-main" data-testid="nexus-conversation"'));
  const firstChatPanel = main.indexOf("<ChatPanel");
  expect(main.slice(0, firstChatPanel)).not.toContain("<CompactingStrip");
  const panel = main.slice(firstChatPanel, main.indexOf("overlays=", firstChatPanel));
  expect(panel).toMatch(/header=\{[\s\S]*<CompactingStrip/);
});
