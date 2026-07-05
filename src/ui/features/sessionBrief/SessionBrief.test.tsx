// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionBrief } from "./SessionBrief";
import type { SessionBriefContract } from "./contract";

afterEach(() => {
  cleanup();
});

describe("SessionBrief", () => {
  it("renders the wire-locked hero, context strip, and four tabs", () => {
    render(<SessionBrief contract={contract()} />);

    expect(screen.getByText("harbor")).toBeTruthy();
    expect(screen.getByText("Context")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Drill down/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Tasks/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Session" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Details" })).toBeTruthy();
    expect(screen.getByText("latest.diff")).toBeTruthy();
  });

  it("switches tabs without losing the persistent context strip", () => {
    render(<SessionBrief contract={contract()} />);

    fireEvent.click(screen.getByRole("tab", { name: /Tasks/ }));

    expect(screen.getByText("Context")).toBeTruthy();
    expect(screen.getByText("background task")).toBeTruthy();
    expect(screen.queryByText("latest.diff")).toBeNull();
  });

  it("runs model, compact, search, and artifact actions through the contract", async () => {
    const onSwitch = vi.fn();
    const compact = vi.fn();
    const openArtifact = vi.fn();
    const search = vi.fn(async () => [
      {
        id: "search",
        name: "search-result.md",
        kind: "md",
        actions: { primary: "view" as const },
      },
    ]);
    render(
      <SessionBrief
        contract={contract({ compact, onSwitch, openArtifact, search })}
      />,
    );

    // The model switcher is the DropdownMenu primitive now — open with a real
    // pointer gesture, then pick from the portaled menu.
    fireEvent.pointerDown(screen.getByRole("button", { name: /gpt-5-codex/ }), {
      pointerType: "mouse",
      button: 0,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "gpt-5.1" }));
    expect(onSwitch).toHaveBeenCalledWith("gpt-5.1");

    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    expect(compact).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Diff" }));
    expect(openArtifact).toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText(/Search/), {
      target: { value: "search" },
    });
    await waitFor(() => expect(search).toHaveBeenCalledWith("search"));
    expect(await screen.findByText("search-result.md")).toBeTruthy();
  });
});

function contract(
  overrides: Partial<{
    compact: () => void;
    onSwitch: (model: string) => void;
    openArtifact: () => void;
    search: SessionBriefContract["drilldown"]["search"];
  }> = {},
): SessionBriefContract {
  return {
    hero: {
      name: "harbor",
      avatar: { kind: "identicon", seed: "harbor" },
      status: { state: "online", label: "online" },
      model: {
        id: "gpt-5-codex",
        options: ["gpt-5-codex", "gpt-5.1"],
        onSwitch: overrides.onSwitch,
      },
      project: "egregore",
      worktree: "wt-p17",
      provenance: {
        id: "codex",
        logo: { kind: "text", value: "CX" },
        title: "Codex",
      },
    },
    context: {
      used: 84_200,
      max: 128_000,
      total: 300_000,
      compact: overrides.compact,
    },
    drilldown: {
      harnessLink: { label: "Codex harness · status", open: () => {} },
      live: { label: "Turn 38 running", startedAt: Date.now() - 12_000 },
      latest: [
        {
          id: "latest",
          name: "latest.diff",
          kind: "diff",
          actions: { primary: "diff", diff: overrides.openArtifact },
        },
      ],
      history: {
        initial: [
          {
            id: "turn-33",
            label: "Earlier · turn 33",
            artifacts: [
              {
                id: "history",
                name: "notes.md",
                kind: "md",
                actions: { primary: "view" },
              },
            ],
          },
        ],
      },
      search: overrides.search ?? (async () => []),
    },
    tasks: {
      subagents: [
        {
          id: "subagent",
          label: "review agent",
          live: true,
          detail: "subagent",
          startedAt: Date.now() - 60_000,
          open: () => {},
        },
      ],
      background: [
        {
          id: "task",
          label: "background task",
          live: false,
          detail: "process",
          startedAt: Date.now() - 120_000,
          durationMs: 60_000,
          open: () => {},
        },
      ],
    },
    session: [
      {
        kind: "chips",
        id: "tools",
        label: "Tools available",
        items: [{ name: "shell", on: true }],
      },
    ],
    details: [
      {
        id: "runtime",
        title: "Runtime",
        rows: [{ label: "Session", value: "s_harbor", mono: true }],
      },
    ],
  };
}
