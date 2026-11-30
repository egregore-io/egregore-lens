// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SessionBrief } from "./SessionBrief";
import type { SessionBriefContract } from "./contract";

afterEach(cleanup);

function makeContract(subagents: SessionBriefContract["tasks"]["subagents"]): SessionBriefContract {
  return {
    hero: {
      name: "harbor",
      avatar: { kind: "identicon", seed: "harbor" },
      status: { state: "online", label: "online" },
      provenance: { id: "codex", logo: { kind: "text", value: "CX" }, title: "Codex" },
    },
    context: {},
    drilldown: {
      latest: [],
      history: { initial: [] },
      search: async () => [],
    },
    tasks: {
      subagents,
      background: [],
    },
    session: [],
    details: [],
  };
}

describe("SessionBrief running subagents", () => {
  it("hides the slim summary bar when zero subagents are running", () => {
    render(<SessionBrief contract={makeContract([])} />);
    expect(screen.queryByTestId("session-brief-subagents-bar")).toBeNull();
  });

  it("shows slim summary bar that activates Tasks tab and renders model, who, task, and elapsed", () => {
    const now = Date.now();
    render(
      <SessionBrief
        contract={makeContract([
          {
            id: "sub-1",
            label: "researcher",
            detail: "Inspect gateway subagents",
            model: "claude-sonnet-4-5",
            live: true,
            startedAt: now - (3 * 60_000 + 14_000),
            open: () => {},
          },
        ])}
      />,
    );

    const bar = screen.getByTestId("session-brief-subagents-bar");
    expect(bar.textContent).toBe("1 subagent running");
    fireEvent.click(bar);

    expect(screen.getByTestId("session-brief").getAttribute("data-tab")).toBe("tasks");
    expect(screen.getByText("researcher")).toBeTruthy();
    expect(screen.getByText(/Inspect gateway subagents/)).toBeTruthy();
    expect(screen.getByText("claude-sonnet-4-5")).toBeTruthy();
    expect(screen.getByText("3m 14s")).toBeTruthy();
  });
});
