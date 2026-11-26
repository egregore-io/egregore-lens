// @vitest-environment jsdom
import { createRef } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageAccount } from "@/ports/usage/UsagePort";
import { UsageStrip } from "./UsageStrip";
import { CliProxyPage } from "./CliProxyPage";

const { usage, navigate } = vi.hoisted(() => ({
  navigate: vi.fn(),
  usage: {
    accounts: [] as UsageAccount[], warn: 40, alert: 15, loading: false, error: null,
    addProfile: vi.fn(), removeProfile: vi.fn(), refresh: vi.fn(), setThresholds: vi.fn(), setEnabled: vi.fn(),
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

  it("shows native credit counts and expiry read-only across a login change and enable cycle", () => {
    const props = { section: "usage", onSection: vi.fn() } as const;
    const { rerender } = render(<CliProxyPage {...props} />);
    const credits = () => within(screen.getByRole("group", { name: "Codex reset credits" }));
    expect(credits().getByText("2")).toBeTruthy();
    expect(credits().getByText(/expires in/)).toBeTruthy();
    expect(credits().queryByRole("button")).toBeNull();
    for (const enabled of [false, true]) {
      usage.accounts = [account("codex", { plan: "pro", enabled,
        reset_credits: { available_count: 1, applicable_count: null, expires_at: [] } })];
      rerender(<CliProxyPage {...props} />);
      expect(credits().getByText("1")).toBeTruthy();
      expect(credits().queryByRole("button")).toBeNull();
      expect(screen.queryByRole("button", { name: /Reset now/i })).toBeNull();
    }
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

  it("omits elapsed or stale observations from current alerts", () => {
    usage.accounts = [account("claude", { stale: true }), account("codex", {
      windows: [{ key: "weekly", label: "Weekly", weekly: true, remaining_amount: null, percent_left: 12, resets_at: now - 10 }],
      reset_credits: { available_count: 1, applicable_count: 0, expires_at: [] },
    })];
    render(<CliProxyPage section="usage" onSection={vi.fn()} />);
    expect(screen.queryByText(/% weekly left,/)).toBeNull();
    expect(screen.getByText("Awaiting an update")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reset" })).toBeNull();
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

it.each(["strip", "quick view", "Accounts"] as const)(
  "%s distinguishes a failed first check from a retained reading",
  async (surface) => {
    usage.accounts = [
      account("glm", { auth_state: "not_seen", stale: true, windows: [], observed_at: null }),
      account("opencode-go", { stale: true, observed_at: now - 3600 }),
    ];
    const view = render(surface === "Accounts" ? <CliProxyPage section="accounts" onSection={vi.fn()} /> : <UsageStrip />);
    let root: HTMLElement = view.container;
    if (surface === "quick view") {
      fireEvent.click(screen.getByRole("button", { name: "Open usage quick view" }));
      root = await screen.findByRole("dialog", { name: "Usage" });
    }
    const withinSurface = within(root);
    expect(withinSurface.queryByText("Not seen yet")).toBeNull();
    expect(withinSurface.queryByText(/Never seen/i)).toBeNull();
    expect(withinSurface.getByText("Usage unavailable")).toBeTruthy();
    expect(withinSurface.getByText(/last known/i)).toBeTruthy();
    expect(withinSurface.queryByText(/weekly left,/)).toBeNull();
    if (surface !== "Accounts") {
      expect(withinSurface.getByRole("meter", { name: "Weekly left" }).getAttribute("aria-valuenow")).toBe("38");
    }
  },
);

it("contains the sheet in the opening Projects pane and leaves the neighboring pane usable", async () => {
  const pane = createRef<HTMLDivElement>();
  render(<div><aside aria-label="Chat"><button>Chat action</button></aside>
    <div ref={pane} className="lens-projects-dashboard"><div className="lens-projects-dashboard-inner">
      <UsageStrip paneRef={pane} /></div></div></div>);
  const opener = screen.getByRole("button", {name: "Open usage quick view"});
  fireEvent.click(opener);
  const sheet = await within(pane.current!).findByRole("dialog", {name:"Usage"});
  expect(sheet.getAttribute("aria-modal")).not.toBe("true");
  const chat = screen.getByRole("button", {name:"Chat action"});
  chat.focus();
  expect(document.activeElement).toBe(chat);
  fireEvent.keyDown(sheet, {key:"Escape"});
  expect(screen.queryByRole("dialog", {name:"Usage"})).toBeNull();
  expect(document.activeElement).toBe(opener);
});
