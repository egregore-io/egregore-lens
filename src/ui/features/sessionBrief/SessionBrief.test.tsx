// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionBrief } from "./SessionBrief";
import type { SessionBriefContract } from "./contract";

afterEach(() => {
  cleanup();
});

describe("SessionBrief", () => {
  it("restores Compact after a rejected request and only reports sent after retry succeeds", async () => {
    let reject!: (error: Error) => void;
    let resolve!: () => void;
    const first = new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
    const second = new Promise<void>((done) => {
      resolve = done;
    });
    const compact = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    render(<SessionBrief contract={contract({ compact })} />);
    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    expect(compact).toHaveBeenCalledTimes(1);
    reject(new Error("binding changed"));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Compact" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(screen.queryByText("Compact sent")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    expect(compact).toHaveBeenCalledTimes(2);
    resolve();
    expect(
      await screen.findByRole("button", { name: "Compact sent" }),
    ).toBeTruthy();
  });

  it("keeps Compact fenced when compact throws CompactUncertainError or contract marks uncertain (strip and telemetry)", async () => {
    const err = new Error("command intent timed out after 120000ms");
    err.name = "CompactUncertainError";
    const compact = vi.fn().mockRejectedValueOnce(err);
    const base = contract({ compact });
    const { rerender } = render(<SessionBrief contract={base} />);
    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    const fenced = await screen.findByRole("button", { name: "Compact unconfirmed" });
    expect((fenced as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(fenced);
    expect(compact).toHaveBeenCalledTimes(1);

    rerender(
      <SessionBrief
        contract={{
          ...base,
          context: { compact, compactState: "uncertain", compactTitle: "Unconfirmed" },
          telemetry: {
            rows: [
              {
                id: "context",
                label: "Context",
                status: "observed",
                capability: "supported",
                summary: "75% remaining · native",
                freshness: "snapshot",
                details: [],
              },
            ],
          },
        }}
      />,
    );
    const fencedTelemetry = screen.getByRole("button", { name: "Compact unconfirmed" });
    expect((fencedTelemetry as HTMLButtonElement).disabled).toBe(true);
    expect(fencedTelemetry.getAttribute("title")).toBe("Unconfirmed");
  });

  it("renders the wire-locked hero, context strip, and four tabs", () => {
    render(<SessionBrief contract={contract()} />);

    expect(screen.getAllByText("harbor").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Context")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Artifacts/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Tasks/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Session" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Details" })).toBeTruthy();
    expect(screen.getByText("latest.diff")).toBeTruthy();
    expect(document.querySelector(".lens-brief-card-time")).toBeTruthy();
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
        recency: "earlier" as const,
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

    fireEvent.change(screen.getByPlaceholderText(/Filter artifacts/), {
      target: { value: "search" },
    });
    await waitFor(() => expect(search).toHaveBeenCalledWith("search"));
    expect(await screen.findByText("search-result.md")).toBeTruthy();
    expect(
      document.querySelector(
        '.lens-brief-card-recency[data-recency="earlier"]',
      )?.textContent,
    ).toBe("earlier");
  });

  it("keeps Drill down fixed while its artifact history owns overflow", () => {
    render(<SessionBrief contract={contract({})} />);

    const brief = screen.getByTestId("session-brief");
    expect(brief.getAttribute("data-tab")).toBe("drilldown");
    expect(screen.getByTestId("artifact-history-scroll")).toBeTruthy();
    expect(
      document.querySelector(
        '.lens-brief-card-recency[data-recency="latest"]',
      ),
    ).toBeTruthy();
    expect(
      document.querySelector(
        '.lens-brief-card-recency[data-recency="earlier"]',
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /^Tasks/ }));
    expect(brief.getAttribute("data-tab")).toBe("tasks");
  });

  it("redraws Earlier artifacts when a complete PACT projection replaces a head-only result", async () => {
    const headOnly = contract();
    const complete = contract();
    const { rerender } = render(
      <SessionBrief
        contract={{
          ...headOnly,
          drilldown: {
            ...headOnly.drilldown,
            history: { initial: [], total: 2 },
          },
        }}
      />,
    );

    expect(screen.getByText("No earlier artifacts.")).toBeTruthy();

    rerender(<SessionBrief contract={complete} />);

    expect(await screen.findByText("notes.md")).toBeTruthy();
    expect(screen.queryByText("No earlier artifacts.")).toBeNull();
  });

  it("renders wire storage rows under details cards", async () => {
    const reveal = vi.fn();
    const kill = vi.fn();
    render(<SessionBrief contract={contract({ reveal, kill })} />);

    fireEvent.click(screen.getByRole("tab", { name: "Details" }));

    expect(screen.getByText("Folder")).toBeTruthy();
    expect(screen.getByText("~/Projects/egregore")).toBeTruthy();
    expect(screen.getByText("Lifecycle")).toBeTruthy();
    expect(screen.getByText(/kill stops the process/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Reveal" }));
    expect(reveal).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));
    expect(kill).toHaveBeenCalled();
  });

  it("renders a lane-provided custom avatar slot", () => {
    render(<SessionBrief contract={contract({ customAvatar: true })} />);

    expect(screen.getByTestId("custom-avatar")).toBeTruthy();
  });

  it("renders a traffic strip when the contract supplies thread traffic", () => {
    render(
      <SessionBrief
        contract={contract({
          context: {
            kind: "traffic",
            label: "Traffic",
            bars: [1, 3, 2, 6, 9],
            countLabel: "23 msgs · 24h",
            unreadLabel: "4 new",
            markRead: vi.fn(),
          },
        })}
      />,
    );

    expect(screen.getByText("Traffic")).toBeTruthy();
    expect(screen.getByText("23 msgs · 24h")).toBeTruthy();
    expect(screen.getByText("4 new")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mark read" })).toBeTruthy();
  });

  it("uses tab two as Members when member rows are supplied", () => {
    const openBrief = vi.fn();
    render(
      <SessionBrief
        contract={contract({
          members: {
            rows: [
              {
                id: "harbor",
                name: "harbor",
                handle: "claude",
                role: "lead",
                presence: "online",
                detail: "standing by",
                avatarSeed: "agent:harbor",
                openBrief,
              },
            ],
          },
        })}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: /Members/ }));

    expect(screen.getAllByText("harbor").length).toBeGreaterThan(0);
    expect(screen.getByText("standing by")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Brief" }));
    expect(openBrief).toHaveBeenCalled();
  });
});

function contract(
  overrides: Partial<{
    compact: () => void;
    context: SessionBriefContract["context"];
    onSwitch: (model: string) => void;
    openArtifact: () => void;
    search: SessionBriefContract["drilldown"]["search"];
    reveal: () => void;
    kill: () => void;
    customAvatar: boolean;
    members: SessionBriefContract["members"];
  }> = {},
): SessionBriefContract {
  return {
    hero: {
      name: "harbor",
      avatar: overrides.customAvatar
        ? {
            kind: "custom",
            key: "identity:harbor",
            node: <span data-testid="custom-avatar" />,
          }
        : { kind: "identicon", seed: "harbor" },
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
    context: overrides.context ?? {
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
          recency: "latest",
          createdAt: Date.now() - 60_000,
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
                recency: "earlier",
                createdAt: Date.now() - 120_000,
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
    ...(overrides.members ? { members: overrides.members } : {}),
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
        storage: [
          {
            label: "Folder",
            value: "~/Projects/egregore",
            mono: true,
            actions: [{ label: "Reveal", run: overrides.reveal ?? (() => {}) }],
          },
          {
            label: "Lifecycle",
            value:
              "session is durable — kill stops the process, evict also drops the runtime seat",
            actions: [
              {
                label: "Kill",
                tone: "warn",
                run: overrides.kill ?? (() => {}),
              },
            ],
          },
        ],
      },
    ],
  };
}
