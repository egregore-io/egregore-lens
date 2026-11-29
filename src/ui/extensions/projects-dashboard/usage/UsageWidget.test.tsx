// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UsageAccount } from "@/ports/usage/UsagePort";
import { UsageWidget } from "./UsageWidget";

const { usage, navigate } = vi.hoisted(() => ({
  navigate: vi.fn(), usage: { accounts: [] as UsageAccount[], warn: 40, alert: 15, loading: false, error: null as string | null },
}));
vi.mock("@/ports/usage/UsagePort", () => ({ useUsage: () => usage }));
vi.mock("@/ui/extensions/host", () => ({ useNavigation: () => ({ to: navigate }) }));
const now = 1_800_000_000;
const row = (provider: UsageAccount["provider"], changes: Partial<UsageAccount> = {}): UsageAccount => ({
  provider, slot: 1, enabled: true, connected: true, account_version: "not-for-display", auth_state: "ok", stale: false,
  plan: null, reset_credits: null, history: [], observed_at: now - 60, next_check_at: now + 240,
  windows: [{ key: "weekly", label: "Weekly", weekly: true, percent_left: 68, remaining_amount: null, resets_at: now + 7200 }],
  ...changes,
});
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now * 1000); usage.loading = false; usage.error = null;
  usage.accounts = [row("claude"), row("agy"), row("codex"), row("glm"), row("opencode-go")]; navigate.mockClear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("shows every harness in the global quota view without aggregating incompatible allowances or printing identity", () => {
  render(<UsageWidget />);
  const widget = screen.getByRole("region", { name: "Harness usage" });
  for (const name of ["Claude", "agy", "Codex", "GLM", "OpenCode Go"]) {
    expect(within(widget).getByRole("heading", { name })).toBeTruthy();
  }
  expect(within(widget).getAllByRole("meter")).toHaveLength(5);
  expect(within(widget).getAllByText("68%")).toHaveLength(5);
  expect(within(widget).getAllByText(/Checked 1m 0s ago/)).toHaveLength(5);
  expect(widget.textContent).not.toContain("not-for-display");
  fireEvent.click(within(widget).getByRole("button", { name: "Usage details" }));
  expect(navigate).toHaveBeenCalledWith({ kind: "extension-surface", extensionId: "lens.projects", extensionSurfaceId: "cli-proxy", params: { section: "usage" } });
});

it("keeps disabled, expired, last-known, count-only and reset-passed evidence honest", () => {
  usage.accounts = [row("claude", { stale: true }), row("agy", { enabled: false }),
    row("codex", { auth_state: "expired" }), row("glm", { windows: [{ key: "calls", label: "Calls", weekly: false, percent_left: null, remaining_amount: 12, resets_at: null }] }),
    row("opencode-go", { windows: [{ key: "weekly", label: "Weekly", weekly: true, percent_left: 99, remaining_amount: null, resets_at: now - 1 }] })];
  render(<UsageWidget />);
  expect(screen.getByText(/Last known/)).toBeTruthy();
  expect(screen.getByText("Not monitored")).toBeTruthy();
  expect(screen.getAllByText(/Login expired/)).toHaveLength(2);
  expect(screen.getByText("12 left")).toBeTruthy();
  expect(screen.getByText("Awaiting update")).toBeTruthy();
  expect(screen.queryByText("99%")).toBeNull();
  expect(screen.getAllByRole("meter")).toHaveLength(3);
  expect(document.querySelectorAll('[role="meter"][data-reported="true"]')).toHaveLength(1);
});

it("keeps all five harnesses visible for loading, failure and missing readings", () => {
  usage.accounts = []; usage.loading = true;
  const { rerender } = render(<UsageWidget />);
  expect(screen.getAllByText("Checking usage…")).toHaveLength(5);
  usage.loading = false; usage.error = "Usage check unavailable.";
  rerender(<UsageWidget />);
  expect(screen.getAllByText("Usage unavailable")).toHaveLength(5);
  expect(screen.getByRole("alert").textContent).toContain("Usage details to retry");
});

it("renders separate local slots and all model windows without exposing account versions", () => {
  usage.accounts = [row("claude"), row("claude", { slot: 2, windows: [
    ...row("claude").windows, { key: "five_hour", label: "5-hour limit", weekly: false, percent_left: 23, remaining_amount: null, resets_at: now + 3600 },
  ] })];
  render(<UsageWidget />);
  expect(screen.getByRole("heading", { name: "Claude · Account 1" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Claude · Account 2" })).toBeTruthy();
  expect(screen.getByText("23%")).toBeTruthy();
  expect(screen.getAllByRole("meter")).toHaveLength(3);
});
