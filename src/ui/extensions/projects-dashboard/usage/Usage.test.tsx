// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageAccount } from "@/ports/usage/UsagePort";
import { UsageStrip } from "./UsageStrip";
import { CliProxyPage } from "./CliProxyPage";

const { usage, navigate } = vi.hoisted(() => ({
  navigate: vi.fn(),
  usage: {
    accounts: [] as UsageAccount[], warn: 40, alert: 15, loading: false, error: null,
    addProfile: vi.fn(), removeProfile: vi.fn(), refresh: vi.fn(), resetCodex: vi.fn(), setThresholds: vi.fn(), setEnabled: vi.fn(),
  },
}));
vi.mock("@/ports/usage/UsagePort", () => ({ useUsage: () => usage }));
vi.mock("@/ui/extensions/host", () => ({ useNavigation: () => ({ to: navigate }) }));

const now = Math.floor(Date.now() / 1000);
function account(provider: UsageAccount["provider"], changes: Partial<UsageAccount> = {}): UsageAccount {
  return {
    provider, slot: 1, enabled: true, auth_state: "ok", plan: null, stale: false,
    observed_at: now, next_check_at: now + 300, reset_credits: null, history: [],
    windows: [{ key: "week", label: "Weekly", weekly: true, remaining_amount: null,
      percent_left: 38, resets_at: now + 52 * 3600 }], ...changes,
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  usage.accounts = [
    account("claude"),
    account("codex", { reset_credits: { available_count: 2, applicable_count: 1, expires_at: [now + 86500] } }),
    account("glm", { auth_state: "expired", windows: [] }),
    account("agy", { windows: [{ key: "pro", label: "Pro", percent_left: null, weekly: false, remaining_amount: 9, resets_at: null }] }),
    account("opencode-go", { enabled: false, windows: [], auth_state: "not_seen" }),
  ];
  usage.resetCodex.mockResolvedValue("reset");
  usage.addProfile.mockResolvedValue(undefined);
  usage.removeProfile.mockResolvedValue(undefined);
  usage.setThresholds.mockResolvedValue(undefined);
  usage.setEnabled.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe("Projects usage", () => {
  it("shows enabled profiles, percent remaining and count-only buckets, and opens the shared quick view", async () => {
    render(<UsageStrip />);
    const strip = screen.getByRole("region", { name: "Usage" });
    expect(within(strip).getAllByText("38%")).toHaveLength(2);
    expect(within(strip).getByText("9 left")).toBeTruthy();
    expect(within(strip).getByText("Login expired")).toBeTruthy();
    expect(within(strip).queryByText("OpenCode Go")).toBeNull();
    fireEvent.click(within(strip).getByRole("button", { name: /Open usage/ }));
    const sheet = await screen.findByRole("dialog", { name: "Usage" });
    expect(within(sheet).getByText("Agent alerts")).toBeTruthy();
    expect(within(sheet).getByText(/Claude: 38% weekly left, 52 hours to reset/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Open in CLI Proxy" }));
    expect(navigate).toHaveBeenCalledWith({
      kind: "extension-surface", extensionId: "lens.projects", extensionSurfaceId: "cli-proxy", params: { section: "usage" },
    });
  });

  it("requires a second, explicit choice before spending a reset", async () => {
    const { rerender } = render(<CliProxyPage section="usage" onSection={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(usage.resetCodex).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(usage.resetCodex).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset now" }));
    expect(usage.resetCodex).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("status", { name: "Reset result" })).toBeTruthy();
    usage.accounts = [account("codex", { auth_state: "not_seen", reset_credits: null })];
    rerender(<CliProxyPage section="usage" onSection={vi.fn()} />);
    expect(screen.getByRole("status", { name: "Reset result" }).textContent).toContain("Reset applied");
  });

  it("labels deferred proxy tools and connects account switches", () => {
    const onSection = vi.fn();
    render(<CliProxyPage section="accounts" onSection={onSection} />);
    for (const name of ["Routing", "Proxy", "Logs"]) {
      const tab = screen.getByRole("button", { name: name + " later" }) as HTMLButtonElement;
      expect(tab.disabled).toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: "Usage and quotas" }));
    expect(onSection).toHaveBeenCalledWith("usage");
    fireEvent.click(screen.getByRole("switch", { name: "Include Codex in usage and alerts" }));
    expect(usage.setEnabled).toHaveBeenCalledWith("codex", false, 1);
  });

  it("omits elapsed or stale observations from current alerts and blocks unavailable resets", () => {
    usage.accounts = [account("claude", { stale: true }), account("codex", {
      windows: [{ key: "weekly", label: "Weekly", weekly: true, remaining_amount: null, percent_left: 12, resets_at: now - 10 }],
      reset_credits: { available_count: 1, applicable_count: 0, expires_at: [] },
    })];
    render(<CliProxyPage section="usage" onSection={vi.fn()} />);
    expect(screen.queryByText(/% weekly left,/)).toBeNull();
    expect(screen.getByText("Awaiting an update")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Reset" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

it("uses compact strip labels and keeps full names on meter descriptions", () => {
  usage.accounts = [account("claude", { windows: [
    { key: "seven_day_fable_5", label: "7-day Fable 5", percent_left: 2, remaining_amount: null, resets_at: null, weekly: true },
    { key: "five_hour", label: "5-hour limit", percent_left: 70, remaining_amount: null, resets_at: null, weekly: false },
    { key: "seven_day", label: "7-day limit", percent_left: 73, remaining_amount: null, resets_at: null, weekly: true },
  ] })];
  render(<UsageStrip />);
  for (const label of ["7d Fable", "5h", "7d"]) expect(screen.getByText(label)).toBeTruthy();
  expect(screen.getByRole("meter", { name: "7-day Fable 5 left" })).toBeTruthy();
});

it("keeps native slots separate and requires confirmation before removing a profile", async () => {
  usage.accounts = [account("claude"), account("claude", { slot: 2, capture_command: "capture-example" })];
  render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
  expect(screen.getByText("Local profile 2")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Add local profile" }));
  expect(usage.addProfile).toHaveBeenCalledWith("claude");
  await waitFor(() => expect((screen.getByRole("button", { name: "Add local profile" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Remove Claude profile 2" }));
  expect(usage.removeProfile).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Remove profile" }));
  expect(usage.removeProfile).toHaveBeenCalledWith("claude", 2);
});

it("saves an ordered threshold pair and leaves invalid edits local", () => {
  render(<CliProxyPage section="usage" onSection={vi.fn()} />);
  const warn = screen.getByRole("spinbutton", { name: "Warn below percent left" });
  fireEvent.change(warn, { target: { value: "10" } });
  fireEvent.blur(warn);
  expect(usage.setThresholds).not.toHaveBeenCalled();
  fireEvent.change(warn, { target: { value: "45" } });
  fireEvent.blur(warn);
  expect(usage.setThresholds).toHaveBeenCalledWith(45, 15);
});
