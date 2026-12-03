// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { CompactionTranscriptMarker } from "./CompactionTranscriptMarker";
import {
  NEXUS_SLASH_COMMAND_KIND,
  SlashCommandMarker,
  parseControlSlashCommand,
} from "./SlashCommandMarker";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

const disposers: Array<() => void> = [];

afterEach(() => {
  while (disposers.length) disposers.pop()!();
  cleanup();
});

describe("parseControlSlashCommand", () => {
  it("matches only /model, /clear, and bare /compact", () => {
    expect(parseControlSlashCommand("/model claude-sonnet-4-6")).toEqual({
      command: "model",
      args: "claude-sonnet-4-6",
    });
    expect(parseControlSlashCommand("  /model  ")).toEqual({ command: "model" });
    expect(parseControlSlashCommand("/clear")).toEqual({ command: "clear" });
    expect(parseControlSlashCommand(" /COMPACT ")).toEqual({ command: "compact" });

    expect(parseControlSlashCommand("/compact keep the API decisions")).toBeNull();
    expect(parseControlSlashCommand("/review")).toBeNull();
    expect(parseControlSlashCommand("/plan build auth")).toBeNull();
    expect(parseControlSlashCommand("/custom-skill arg")).toBeNull();
    expect(parseControlSlashCommand("/model\nwith newline")).toBeNull();
    expect(parseControlSlashCommand("please run /clear")).toBeNull();
  });
});

describe("SlashCommandMarker", () => {
  it("does not show a successful outcome for an explicitly failed or neutral sent command", () => {
    const { rerender } = render(
      <SlashCommandMarker
        role="system"
        content="/clear"
        metadata={{ slashCommand: { command: "clear", phase: "failed" } }}
      />,
    );
    const marker = screen.getByTestId("nexus-slash-command-marker");
    expect(marker.getAttribute("data-state")).toBe("failed");
    expect(marker.textContent).not.toContain("Context cleared");
    expect(marker.textContent).toContain("Failed");

    rerender(
      <SlashCommandMarker
        role="system"
        content="/clear"
        metadata={{ slashCommand: { command: "clear", phase: "sent" } }}
      />,
    );
    const sent = screen.getByTestId("nexus-slash-command-marker");
    expect(sent.getAttribute("data-state")).toBe("sent");
    expect(sent.textContent).not.toContain("Context cleared");
  });

  it("renders centred hairline separator for /model, /clear, running/done /compact, and failed commands", () => {
    const { rerender } = render(
      <SlashCommandMarker
        role="system"
        content="/model claude-sonnet-4-6"
        metadata={{
          source: "nexus-slash-command",
          slashCommand: {
            command: "model",
            args: "claude-sonnet-4-6",
            phase: "done",
          },
        }}
      />,
    );

    const separator = screen.getByRole("separator");
    expect(separator.className).toContain("nx-event-sep");
    expect(separator.className).toContain("nx-compact-marker-row");
    const marker = screen.getByTestId("nexus-slash-command-marker");
    expect(marker.getAttribute("data-command")).toBe("model");
    expect(marker.getAttribute("data-state")).toBe("done");
    expect(marker.querySelector(".nx-cmd-chip")?.textContent).toBe("/model");
    expect(marker.textContent).toContain("claude-sonnet-4-6");

    rerender(
      <SlashCommandMarker
        role="system"
        content="/clear"
        metadata={{
          source: "nexus-slash-command",
          slashCommand: { command: "clear", phase: "done" },
        }}
      />,
    );
    const cleared = screen.getByTestId("nexus-slash-command-marker");
    expect(cleared.getAttribute("data-command")).toBe("clear");
    expect(cleared.querySelector(".nx-cmd-chip")?.textContent).toBe("/clear");
    expect(cleared.textContent).toContain("Context cleared");

    rerender(
      <SlashCommandMarker
        role="system"
        content="/compact"
        metadata={{
          source: "nexus-slash-command",
          slashCommand: { command: "compact", phase: "running" },
        }}
      />,
    );
    const running = screen.getByTestId("nexus-slash-command-marker");
    expect(running.getAttribute("data-state")).toBe("running");
    expect(running.getAttribute("role")).toBe("status");
    expect(running.querySelector(".nx-compact-spin-sm")).not.toBeNull();
    expect(running.textContent).toContain("Compacting…");

    rerender(
      <SlashCommandMarker
        role="system"
        content="/model bad-model"
        metadata={{
          source: "nexus-slash-command",
          slashCommand: {
            command: "model",
            args: "bad-model",
            phase: "failed",
            detail: "Unknown model",
          },
        }}
      />,
    );
    const failed = screen.getByTestId("nexus-slash-command-marker");
    expect(failed.getAttribute("data-state")).toBe("failed");
    expect(failed.textContent).toContain("Unknown model");
  });

  it("shares the centred hairline separator layout with CompactionTranscriptMarker and wires into ChatTurn", () => {
    disposers.push(registerChatRowRenderer(NEXUS_SLASH_COMMAND_KIND, SlashCommandMarker));

    const { container } = render(
      <>
        <ChatTurn
          role="system"
          content="/model claude-opus-4-6"
          renderKind={NEXUS_SLASH_COMMAND_KIND}
          metadata={{
            source: "nexus-slash-command",
            slashCommand: { command: "model", args: "claude-opus-4-6", phase: "done" },
          }}
        />
        <CompactionTranscriptMarker
          role="system"
          content=""
          metadata={{
            source: "nexus-compaction",
            compaction: { operationId: "cmp-1", phase: "ended", trigger: "manual" },
          }}
        />
      </>,
    );

    const separators = container.querySelectorAll(".nx-compact-marker-row.nx-event-sep");
    expect(separators).toHaveLength(2);
    expect(screen.getByTestId("nexus-slash-command-marker").textContent).toContain("claude-opus-4-6");
    expect(screen.getByTestId("nexus-compaction-marker").textContent).toContain("Context compacted");
  });

  it("renders nothing when slashCommand metadata is missing or invalid", () => {
    const { container } = render(<SlashCommandMarker role="system" content="/clear" metadata={{}} />);
    expect(container.firstChild).toBeNull();
  });
});
