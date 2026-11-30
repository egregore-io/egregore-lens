// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "../chatContractContext";
import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import type { NexusSubagent } from "@/runtime/nexus/contract/types";

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => {
    throw new Error("Plugin scope must not read the selected native session");
  },
}));

afterEach(cleanup);

function mountComposer(
  subagents?: readonly NexusSubagent[],
  onOpenBriefTasks?: () => void,
) {
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "agent-session", scope: "primary" },
    transcript: { rows: [], messages: [] },
    composer: { inFlight: false, submit() {} },
    addOns: subagents
      ? { subagents: { items: subagents, onOpenBriefTasks } }
      : undefined,
  });
  return render(
    <ChatContractProvider contract={contract}>
      <AuxiliaryChatBar>
        <div data-testid="input-card" />
      </AuxiliaryChatBar>
    </ChatContractProvider>,
  );
}

describe("Composer subagents bar", () => {
  it("hides the subagents bar when zero subagents are running", () => {
    mountComposer([{ id: "done-1", who: "worker", startedAt: Date.now() - 10_000, live: false }]);
    expect(screen.queryByTestId("composer-subagents-trigger")).toBeNull();
  });

  it("shows slim running count trigger and opens drill-down popover with Escape focus restore", () => {
    const now = Date.now();
    const onOpenBriefTasks = vi.fn();
    mountComposer(
      [
        {
          id: "sub-1",
          who: "research",
          task: "Check bridge schemas",
          model: "gpt-5-codex",
          startedAt: now - (3 * 60_000 + 14_000),
          live: true,
        },
        {
          id: "sub-2",
          who: "verifier",
          task: "Run vitest",
          model: "claude-haiku-4-5",
          startedAt: now - 12_000,
          live: true,
        },
      ],
      onOpenBriefTasks,
    );

    const trigger = screen.getByTestId("composer-subagents-trigger");
    expect(trigger.textContent).toBe("2 subagents running");
    expect(trigger.textContent).not.toContain("waiting");
    expect(trigger.textContent).not.toContain("finished");

    fireEvent.click(trigger);

    expect(screen.getByText("research")).toBeTruthy();
    expect(screen.getByText("Check bridge schemas")).toBeTruthy();
    expect(screen.getByText("gpt-5-codex")).toBeTruthy();
    expect(screen.getByText("3m 14s")).toBeTruthy();
    expect(screen.getByText("verifier")).toBeTruthy();
    expect(screen.getByText("12s")).toBeTruthy();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("list")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Brief" }));
    expect(onOpenBriefTasks).toHaveBeenCalledTimes(1);
  });
});
