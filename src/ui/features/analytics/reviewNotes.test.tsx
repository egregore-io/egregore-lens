// @vitest-environment jsdom
// runner's review notes on 88f90bf37 (T-1632): global budget scope and request-log paging.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BudgetRule } from "@/runtime";
import { buildConfig, type BudgetDraft } from "./AnalyticsConfigEditor";
import { RequestLog } from "./RequestLog";
import { createFixtureAnalytics, fixtureConfig } from "./analyticsFixtures";

afterEach(cleanup);

const rule = (over: Partial<BudgetRule> = {}): BudgetRule => ({
  id: "",
  label: "",
  scopeKind: "agent",
  scopeId: "",
  period: "daily",
  limitUsd: 0,
  warnAtPct: 80,
  enabled: true,
  ...over,
});

describe("global budgets", () => {
  it("save an empty scopeId whatever their label, new or switched to global", () => {
    const base = fixtureConfig();
    const budgets: BudgetDraft[] = [
      { key: "n", isNew: true, label: "Everything", scopeKind: "global", period: "weekly", limit: "300", rule: rule() },
      {
        key: "b3",
        isNew: false,
        label: "Egregore Lens",
        scopeKind: "global",
        period: "weekly",
        limit: "500",
        rule: rule({ id: "b3", label: "Egregore Lens", scopeKind: "project", scopeId: "p_lens" }),
      },
      { key: "a", isNew: true, label: "runner", scopeKind: "agent", period: "daily", limit: "25", rule: rule() },
    ];
    const saved = buildConfig(base, [], budgets, "80");
    if (typeof saved === "string") throw new Error(saved);
    expect(saved.budgets.map((b) => [b.label, b.scopeKind, b.scopeId])).toEqual([
      ["Everything", "global", ""],
      ["Egregore Lens", "global", ""],
      ["runner", "agent", "runner"],
    ]);
  });
});

describe("request log paging", () => {
  it("goes back to the newest page when the window, project or ticket changes", async () => {
    const base = createFixtureAnalytics({ logRows: 60 });
    const api = { ...base, requestLog: vi.fn(base.requestLog) };
    const view = (window: "7d" | "30d", filter: { projectId?: string; ticketRef?: string }) => (
      <RequestLog api={api} window={window} timezone="UTC" filter={filter} summary={null} epoch={0} />
    );
    const range = () => screen.getByTestId("an-log-range").textContent;
    const toPage3 = async () => {
      fireEvent.click(await screen.findByRole("button", { name: /Older/ }));
      await waitFor(() => expect(range()).toBe("26–50 of 60"));
      fireEvent.click(screen.getByRole("button", { name: /Older/ }));
      await waitFor(() => expect(range()).toBe("51–60 of 60"));
    };
    const { rerender } = render(view("7d", {}));
    await toPage3();

    rerender(view("30d", {}));
    await waitFor(() => expect(range()).toBe("1–25 of 60"));
    expect(api.requestLog).toHaveBeenLastCalledWith(expect.objectContaining({ window: "30d", offset: 0 }));
    // No request ever asked for the old offset under the new window.
    expect(api.requestLog.mock.calls.some(([a]) => a?.window === "30d" && a.offset !== 0)).toBe(false);

    await toPage3();
    rerender(view("30d", { projectId: "p_lens" }));
    await waitFor(() => expect(api.requestLog).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "p_lens", offset: 0 })));

    await toPage3();
    rerender(view("30d", { projectId: "p_lens", ticketRef: "T-1" }));
    await waitFor(() => expect(api.requestLog).toHaveBeenLastCalledWith(expect.objectContaining({ ticketRef: "T-1", offset: 0 })));
  });
});
