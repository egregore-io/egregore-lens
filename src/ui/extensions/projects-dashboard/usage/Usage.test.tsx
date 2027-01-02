// @vitest-environment jsdom
import { createRef } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageAccount } from "@/ports/usage/UsagePort";
import { UsageStrip } from "./UsageStrip";
import { CliProxyPage, CliProxySurface } from "./CliProxyPage";

const { usage, navigate } = vi.hoisted(() => ({
  navigate: vi.fn(),
  usage: {
    accounts: [] as UsageAccount[], warn: 40, alert: 15, loading: false, error: null,
    addAccount: vi.fn(), removeAccount: vi.fn(), beginSignIn: vi.fn(), completeSignIn: vi.fn(), cancelSignIn: vi.fn(),
    connectKey: vi.fn(), redeemReset: vi.fn(), refresh: vi.fn(), setThresholds: vi.fn(), setEnabled: vi.fn(),
    listActiveAgents: vi.fn(),
  },
}));
vi.mock("@/ports/usage/UsagePort", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ports/usage/UsagePort")>();
  return { ...actual, useUsage: () => usage };
});
vi.mock("@/ui/extensions/host", () => ({ useNavigation: () => ({ to: navigate }) }));

const now = Math.floor(Date.now() / 1000);
function account(provider: UsageAccount["provider"], changes: Partial<UsageAccount> = {}): UsageAccount {
  return {
    provider, slot: 1, enabled: true, connected: true, account_version: "local-v1", auth_state: "ok", plan: null, stale: false,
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
    account("opencode-go", { connected: false, account_version: null, enabled: false, windows: [], auth_state: "not_seen" }),
  ];
  usage.addAccount.mockResolvedValue(2);
  usage.removeAccount.mockResolvedValue(undefined);
  usage.beginSignIn.mockResolvedValue({ status: "pending", login_id: "fixture-flow", callback_required: false });
  usage.completeSignIn.mockResolvedValue({ status: "pending" });
  usage.cancelSignIn.mockResolvedValue(undefined);
  usage.connectKey.mockResolvedValue(undefined);
  usage.redeemReset.mockResolvedValue("reset");
  usage.setThresholds.mockResolvedValue(undefined);
  usage.setEnabled.mockResolvedValue(undefined);
  usage.listActiveAgents.mockResolvedValue({ status: "available", agents: [] });
});
afterEach(cleanup);

it("uses the same agy bars in the compact strip and details regardless of producer or percentage order", () => {
  usage.accounts = [account("agy", { windows: [
    { key: "bucket_1", label: "Gemini Weekly", weekly: true, percent_left: 85, remaining_amount: null, resets_at: now + 5000 },
    { key: "bucket_2", label: "Gemini Daily", weekly: false, percent_left: 74, remaining_amount: null, resets_at: now + 2400 },
    { key: "bucket_3", label: "Claude and GPT Weekly", weekly: true, percent_left: 21, remaining_amount: null, resets_at: now + 5000 },
    { key: "bucket_4", label: "Claude and GPT Daily", weekly: false, percent_left: 14, remaining_amount: null, resets_at: now + 2400 },
  ] })];
  const dashboard = render(<UsageStrip />);
  const meters = (el: HTMLElement) => within(el).getAllByRole("meter").map(m => m.getAttribute("aria-label"));
  const selected = meters(dashboard.container);
  expect(selected).toEqual(["Claude and GPT Weekly left", "Claude and GPT Daily left"]);
  expect(dashboard.container.querySelector(".usage-allowance-legend")).toBeNull();
  dashboard.unmount();
  const details = render(<CliProxyPage section="usage" onSection={vi.fn()} />);
  expect(meters(details.container)).toEqual(selected.map(label => "agy " + label));
  usage.accounts[0].windows.reverse();
  details.rerender(<CliProxyPage section="usage" onSection={vi.fn()} />);
  expect(meters(details.container)).toEqual(selected.map(label => "agy " + label));
});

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
    fireEvent.click(within(sheet).getByRole("button", { name: "Open in CLI Manager" }));
    expect(navigate).toHaveBeenCalledWith({
      kind: "extension-surface", extensionId: "lens.nexus", extensionSurfaceId: "nexus", params: { view: "manager", section: "usage" },
    });
  });

  it("binds confirmed reset to the current connected login and invalidates it on replacement or disable", async () => {
    const props = { section: "usage", onSection: vi.fn() } as const;
    const { rerender } = render(<CliProxyPage {...props} />);
    const credits = () => within(screen.getByRole("group", { name: "Codex reset credits" }));
    expect(credits().getByText("2")).toBeTruthy();
    fireEvent.click(credits().getByRole("button", {name: "Reset"}));
    expect(usage.redeemReset).not.toHaveBeenCalled();
    expect(credits().getByText(/spends 1 of 2 banked resets/i)).toBeTruthy();
    const a = usage.accounts.find(row => row.provider === "codex")!;
    usage.accounts = [{ ...a, account_version: "local-v2" }];
    rerender(<CliProxyPage {...props} />);
    expect(credits().queryByRole("button", {name: "Reset now"})).toBeNull();
    fireEvent.click(credits().getByRole("button", {name: "Reset"}));
    usage.accounts = [{ ...usage.accounts[0], enabled: false }];
    rerender(<CliProxyPage {...props} />);
    usage.accounts = [{ ...usage.accounts[0], enabled: true }];
    rerender(<CliProxyPage {...props} />);
    expect(credits().queryByRole("button", {name: "Reset now"})).toBeNull();
    fireEvent.click(credits().getByRole("button", {name: "Reset"}));
    fireEvent.click(credits().getByRole("button", {name: "Cancel"}));
    expect(usage.redeemReset).not.toHaveBeenCalled();
    fireEvent.click(credits().getByRole("button", {name: "Reset"}));
    fireEvent.click(credits().getByRole("button", {name: "Reset now"}));
    await waitFor(() => expect(usage.redeemReset).toHaveBeenCalledWith(1, "local-v2", expect.any(String)));
    expect(usage.redeemReset).toHaveBeenCalledTimes(1);
  });

  it("labels held failover routing honestly and connects account switches", () => {
    const onSection = vi.fn();
    render(<CliProxyPage section="accounts" onSection={onSection} showInlineNav />);
    fireEvent.click(screen.getByRole("button", { name: /Allowance Windows/ }));
    expect(onSection).toHaveBeenCalledWith("usage");
    fireEvent.click(screen.getByRole("button", { name: /Failover Routing/ }));
    expect(onSection).toHaveBeenCalledWith("routing");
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
    expect(screen.getByText("Awaiting update")).toBeTruthy();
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
  expect(screen.getByText("7d·5h")).toBeTruthy();
  expect(screen.getByTitle("7-day limit · 5-hour limit")).toBeTruthy();
  expect(screen.queryByText("5h")).toBeNull();
  expect(document.querySelector(".usage-allowance-legend")).toBeNull();
  expect(screen.getByRole("meter", { name: "7-day limit left" })).toBeTruthy();
});

it("renders zero OAuth or API-key login triggers after retirement and points expired accounts to vendor CLI", () => {
  usage.accounts = [account("agy", { slot: 1, auth_state: "expired" })];
  const { container } = render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
  expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Log in again" })).toBeNull();
  expect(container.querySelector('input[type="password"]')).toBeNull();
  expect(screen.getByText(/Sign in via the vendor CLI in your terminal/i)).toBeTruthy();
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
      expect(withinSurface.getByRole("meter", { name: /Weekly left$/ }).getAttribute("aria-valuenow")).toBe("38");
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

it("retains the same confirmed reset request after an uncertain receipt", async () => {
  usage.redeemReset.mockResolvedValueOnce("uncertain").mockResolvedValueOnce("already_redeemed");
  render(<CliProxyPage section="usage" onSection={vi.fn()} />);
  const credits = within(screen.getByRole("group", {name:"Codex reset credits"}));
  fireEvent.click(credits.getByRole("button", {name:"Reset"}));
  fireEvent.click(credits.getByRole("button", {name:"Reset now"}));
  fireEvent.click(await credits.findByRole("button", {name:"Retry reset"}));
  fireEvent.click(credits.getByRole("button", {name:"Reset now"}));
  await credits.findByText("This reset was already applied.");
  expect(usage.redeemReset.mock.calls[0]).toEqual(usage.redeemReset.mock.calls[1]);
});

it("confirms account removal before dispatch", async () => {
  render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
  const codex = within(screen.getByRole("region", { name: "Codex" }));
  fireEvent.click(codex.getByRole("button", { name: "Remove Codex account 1" }));
  expect(usage.removeAccount).not.toHaveBeenCalled();
  fireEvent.click(codex.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(usage.removeAccount).toHaveBeenCalledWith("codex", 1, "local-v1"));
});

it.each([{slot:1, version:"owner-a"}, {slot:2, version:null}])(
  "requires fresh removal confirmation after replacement in slot $slot", ({slot, version}) => {
    const original = account("glm", {slot, connected: version !== null, account_version: version});
    usage.accounts = [original];
    const props = {section: "accounts", onSection: vi.fn()} as const;
    const view = render(<CliProxyPage {...props} />);
    const glm = within(screen.getByRole("region", {name:"GLM"}));
    const opener = () => glm.getByRole("button", {name: `Remove GLM account ${slot}`});
    fireEvent.click(opener());
    expect(glm.getByRole("button", {name:"Remove"})).toBeTruthy();
    usage.accounts = [{...original, connected: true, account_version:"owner-b"}];
    view.rerender(<CliProxyPage {...props} />);
    expect(glm.queryByRole("button", {name:"Remove"})).toBeNull();
    expect(usage.removeAccount).not.toHaveBeenCalled();

    // A slot can become empty again. Its original confirmation must stay dismissed.
    usage.accounts = [original];
    view.rerender(<CliProxyPage {...props} />);
    expect(glm.queryByRole("button", {name:"Remove"})).toBeNull();
    fireEvent.click(opener());
    fireEvent.click(glm.getByRole("button", {name:"Remove"}));
    expect(usage.removeAccount).toHaveBeenCalledWith("glm", slot, version);
  }
);

it("dismisses a refused removal and asks for a new confirmation without exposing raw errors", async () => {
  usage.removeAccount.mockRejectedValueOnce(new Error("Account changed. Confirm removal again."))
    .mockRejectedValueOnce(new Error("fixture-private-payload"));
  render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
  const codex = within(screen.getByRole("region", {name:"Codex"}));
  const remove = () => {
    fireEvent.click(codex.getByRole("button", {name:"Remove Codex account 1"}));
    fireEvent.click(codex.getByRole("button", {name:"Remove"}));
  };
  remove();
  await codex.findByText("Account changed. Confirm removal again.");
  expect(codex.queryByRole("button", {name:"Remove"})).toBeNull();
  remove();
  await codex.findByText("Could not remove account.");
  expect(screen.queryByText(/fixture-private-payload/)).toBeNull();
});


describe("UsageStrip vendor grouping", () => {
  it("groups multi-account vendors under one vendor header while keeping single-account vendors as single compact rows", async () => {
    usage.accounts = [
      account("claude", {
        slot: 1,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 5, remaining_amount: null, resets_at: now + 60 * 3600 },
          { key: "five_hour", label: "5-hour limit", weekly: false, percent_left: 40, remaining_amount: null, resets_at: now + 7200 },
          { key: "seven_day_fable_5", label: "7-day Fable 5", weekly: true, percent_left: 25, remaining_amount: null, resets_at: now + 60 * 3600 },
        ],
      }),
      account("codex", {
        slot: 1,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 82, remaining_amount: null, resets_at: now + 147 * 3600 },
          { key: "five_hour", label: "5-hour limit", weekly: false, percent_left: 90, remaining_amount: null, resets_at: now + 3600 },
        ],
      }),
      account("claude", {
        slot: 2,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 84, remaining_amount: null, resets_at: now + 50 * 3600 },
          { key: "five_hour", label: "5-hour limit", weekly: false, percent_left: 95, remaining_amount: null, resets_at: now + 3600 },
        ],
      }),
      account("agy", {
        slot: 1,
        windows: [
          { key: "claude_gpt_weekly", label: "Claude and GPT Weekly", weekly: true, percent_left: 85, remaining_amount: null, resets_at: now + 12600 },
          { key: "gemini_weekly", label: "Gemini Weekly", weekly: true, percent_left: 92, remaining_amount: null, resets_at: now + 12600 },
        ],
      }),
      account("glm", { slot: 1, auth_state: "expired", windows: [] }),
      account("opencode-go", { slot: 1, auth_state: "not_seen", windows: [] }),
    ];

    render(<UsageStrip />);
    const strip = screen.getByRole("region", { name: "Usage" });
    const topItems = Array.from(strip.querySelectorAll(".usage-strip-list > li"));
    expect(topItems).toHaveLength(5);

    const vendorOrder = topItems.map(item =>
      item.querySelector(".usage-strip-vendor-name")?.textContent ??
      item.querySelector(".usage-strip-name")?.textContent);
    expect(vendorOrder).toEqual(["Claude", "Codex", "agy", "GLM", "OpenCode Go"]);

    expect(strip.querySelectorAll(".usage-strip-vendor")).toHaveLength(1);
    expect(within(strip).queryByText("Claude · Account 1")).toBeNull();
    expect(within(strip).queryByText("Claude · Account 2")).toBeNull();

    const claudeList = within(strip).getByRole("list", { name: "Claude" });
    const claudeRows = within(claudeList).getAllByRole("button");
    expect(claudeRows).toHaveLength(2);
    expect(claudeRows.map(btn => btn.querySelector(".usage-strip-name")?.textContent)).toEqual(["Account 1", "Account 2"]);
    expect(claudeRows.every(btn => btn.getAttribute("data-nested") === "true")).toBe(true);

    expect(claudeRows[0].getAttribute("aria-label")).toContain("Claude · Account 1");
    expect(claudeRows[0].getAttribute("aria-label")).toContain("5%");
    expect(within(claudeRows[0]).getAllByRole("meter")).toHaveLength(2);
    expect(within(claudeRows[0]).getByText("5%")).toBeTruthy();
    expect(within(claudeRows[0]).getByText(/2d (11|12)h/)).toBeTruthy();
    expect(within(claudeRows[0]).getByLabelText("Weekly allowance below threshold")).toBeTruthy();

    expect(within(claudeRows[1]).getByText("84%")).toBeTruthy();
    expect(within(claudeRows[1]).queryByLabelText("Weekly allowance below threshold")).toBeNull();

    // Extra limits remain available on hover/focus without crowding the compact row.
    fireEvent.focus(claudeRows[0]);
    const tooltips = await screen.findAllByRole("tooltip");
    expect(tooltips.some(tip => tip.textContent?.includes("7-day Fable 5 · 25%"))).toBe(true);

    // Single-account vendors stay single compact rows carrying the vendor name and status.
    expect(within(strip).getByRole("button", { name: /Codex usage/ })).toBeTruthy();
    expect(within(strip).getByRole("button", { name: /agy usage/ })).toBeTruthy();
    expect(within(strip).getByText("Login expired")).toBeTruthy();
    expect(within(strip).getByText("Not seen yet")).toBeTruthy();
  });

  it("handles 3+ accounts with not-seen/error states and collapses to a single row when only one account is enabled", () => {
    usage.accounts = [
      account("claude", {
        slot: 1,
        windows: [{ key: "seven_day", label: "7-day limit", weekly: true, percent_left: 50, remaining_amount: null, resets_at: now + 3600 }],
      }),
      account("claude", {
        slot: 2,
        auth_state: "not_seen",
        stale: true,
        observed_at: null,
        windows: [],
      }),
      account("claude", {
        slot: 3,
        windows: [{ key: "seven_day", label: "7-day limit", weekly: true, percent_left: 10, remaining_amount: null, resets_at: now + 3600 }],
      }),
      account("codex", { slot: 1, enabled: false }),
      account("codex", {
        slot: 2,
        enabled: true,
        windows: [{ key: "seven_day", label: "7-day limit", weekly: true, percent_left: 75, remaining_amount: null, resets_at: now + 7200 }],
      }),
    ];

    render(<UsageStrip />);
    const strip = screen.getByRole("region", { name: "Usage" });
    expect(strip.querySelectorAll(".usage-strip-vendor")).toHaveLength(1);

    const claudeList = within(strip).getByRole("list", { name: "Claude" });
    const claudeRows = within(claudeList).getAllByRole("button");
    // Accounts stay in slot order (Account 1, 2, 3) under their vendor header even when Account 3 is tighter.
    expect(claudeRows.map(btn => btn.querySelector(".usage-strip-name")?.textContent)).toEqual([
      "Account 1",
      "Account 2",
      "Account 3",
    ]);
    expect(within(claudeRows[1]).getByText("Usage unavailable")).toBeTruthy();

    // Only one Codex account is enabled, so it renders as a single compact row rather than a section header.
    const codexRow = within(strip).getByRole("button", { name: /Codex · Account 2 usage/ });
    expect(codexRow.getAttribute("data-nested")).toBeNull();
    expect(codexRow.querySelector(".usage-strip-name")?.textContent).toBe("Codex · Account 2");
  });

  it("restores focus to Account 1's live singleton button when closing quick view after disabling Account 2", async () => {
    usage.accounts = [
      account("claude", {
        slot: 1,
        windows: [{ key: "seven_day", label: "7-day limit", weekly: true, percent_left: 5, remaining_amount: null, resets_at: now + 3600 }],
      }),
      account("claude", {
        slot: 2,
        windows: [{ key: "seven_day", label: "7-day limit", weekly: true, percent_left: 84, remaining_amount: null, resets_at: now + 7200 }],
      }),
    ];

    const view = render(<UsageStrip />);
    const claudeList = screen.getByRole("list", { name: "Claude" });
    const openerButton = within(claudeList).getByRole("button", { name: /Claude · Account 1 usage/ });
    fireEvent.click(openerButton);
    await screen.findByRole("dialog", { name: "Usage" });

    usage.accounts = [usage.accounts[0], { ...usage.accounts[1], enabled: false }];
    view.rerender(<UsageStrip />);
    expect(screen.queryByRole("list", { name: "Claude" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Close usage" }));
    const liveSingleton = screen.getByRole("button", { name: /Claude · Account 1 usage/ });
    expect(liveSingleton.getAttribute("data-nested")).toBeNull();
    expect(document.activeElement).toBe(liveSingleton);
  });

  it("restores focus to Account 1's live nested button when closing quick view after enabling Account 2", async () => {
    usage.accounts = [
      account("claude", {
        slot: 1,
        enabled: true,
        windows: [{ key: "seven_day", label: "7-day limit", weekly: true, percent_left: 5, remaining_amount: null, resets_at: now + 3600 }],
      }),
      account("claude", {
        slot: 2,
        enabled: false,
        windows: [{ key: "seven_day", label: "7-day limit", weekly: true, percent_left: 84, remaining_amount: null, resets_at: now + 7200 }],
      }),
    ];

    const view = render(<UsageStrip />);
    const openerButton = screen.getByRole("button", { name: /Claude · Account 1 usage/ });
    expect(openerButton.getAttribute("data-nested")).toBeNull();
    fireEvent.click(openerButton);
    await screen.findByRole("dialog", { name: "Usage" });

    usage.accounts = [usage.accounts[0], { ...usage.accounts[1], enabled: true }];
    view.rerender(<UsageStrip />);
    const claudeList = screen.getByRole("list", { name: "Claude" });

    fireEvent.click(screen.getByRole("button", { name: "Close usage" }));
    const liveNested = within(claudeList).getByRole("button", { name: /Claude · Account 1 usage/ });
    expect(liveNested.getAttribute("data-nested")).toBe("true");
    expect(document.activeElement).toBe(liveNested);
  });

  it("falls back focus to the Usage strip header button when the opening account row is disabled inside quick view", async () => {
    usage.accounts = [
      account("claude", {
        slot: 1,
        enabled: true,
        windows: [{ key: "seven_day", label: "7-day limit", weekly: true, percent_left: 5, remaining_amount: null, resets_at: now + 3600 }],
      }),
      account("claude", {
        slot: 2,
        enabled: true,
        windows: [{ key: "seven_day", label: "7-day limit", weekly: true, percent_left: 84, remaining_amount: null, resets_at: now + 7200 }],
      }),
    ];

    const view = render(<UsageStrip />);
    const claudeList = screen.getByRole("list", { name: "Claude" });
    fireEvent.click(within(claudeList).getByRole("button", { name: /Claude · Account 1 usage/ }));
    await screen.findByRole("dialog", { name: "Usage" });

    usage.accounts = [{ ...usage.accounts[0], enabled: false }, usage.accounts[1]];
    view.rerender(<UsageStrip />);
    expect(screen.queryByRole("button", { name: /Claude · Account 1 usage/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Close usage" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open usage quick view" }));
  });

  it("derives compact percentage, reset countdown, tone, spoken label and ordering from the governing track windows only", async () => {
    const t = Math.floor(Date.now() / 1000);
    usage.accounts = [
      account("claude", {
        slot: 1,
        observed_at: t,
        windows: [
          { key: "seven_day_fable_5", label: "7-day Fable 5", weekly: true, percent_left: 2, remaining_amount: null, resets_at: t + 125 },
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 73, remaining_amount: null, resets_at: t + 4 * 86400 + 30 },
          { key: "five_hour", label: "5-hour limit", weekly: false, percent_left: 70, remaining_amount: null, resets_at: t + 7230 },
        ],
      }),
      account("codex", {
        slot: 1,
        observed_at: t,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 50, remaining_amount: null, resets_at: t + 3 * 86400 + 30 },
        ],
      }),
    ];

    render(<UsageStrip />);
    const strip = screen.getByRole("region", { name: "Usage" });
    const rows = within(strip).getAllByRole("button").filter(b => b.classList.contains("usage-strip-row"));
    // Codex (50% governing) must sort ahead of Claude (70% governing) despite Claude's hover-only 2% Fable allowance.
    expect(rows.map(r => r.querySelector(".usage-strip-name")?.textContent)).toEqual(["Codex", "Claude"]);

    const claudeRow = rows[1];
    expect(within(claudeRow).getByText("7d·5h")).toBeTruthy();
    expect(claudeRow.querySelector(".usage-strip-value")?.textContent).toBe("70%");
    expect(claudeRow.querySelector(".usage-countdown")?.textContent).toBe("2h 0m");
    expect(claudeRow.getAttribute("data-tone")).toBe("neutral");
    expect(claudeRow.getAttribute("aria-label")).toBe("Claude usage, 5-hour limit 70%, Signed in");
    expect(claudeRow.getAttribute("aria-label")).not.toContain("Fable");
    expect(claudeRow.getAttribute("aria-label")).not.toContain("2%");

    // Hover/focus tooltip still keeps the extra scoped allowance visible.
    fireEvent.focus(claudeRow);
    const tip = await screen.findByRole("tooltip");
    expect(tip.textContent).toContain("7-day Fable 5 · 2%");
    expect(tip.textContent).toContain("7-day limit · 73%");
    expect(tip.textContent).toContain("5-hour limit · 70%");
  });

  it("clears expired percentages from compact value, tone, spoken name, bell and tooltip", async () => {
    const t = Math.floor(Date.now() / 1000);
    usage.accounts = [
      account("claude", {
        slot: 1,
        observed_at: t,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 3, remaining_amount: null, resets_at: t - 10 },
        ],
      }),
      account("codex", {
        slot: 1,
        observed_at: t,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 3, remaining_amount: null, resets_at: t - 10 },
          { key: "five_hour", label: "5-hour limit", weekly: false, percent_left: 70, remaining_amount: null, resets_at: t + 7230 },
        ],
      }),
    ];

    render(<UsageStrip />);
    const strip = screen.getByRole("region", { name: "Usage" });
    const rows = within(strip).getAllByRole("button").filter(b => b.classList.contains("usage-strip-row"));
    // Active Codex (70%) sorts ahead of elapsed Claude (no live percent).
    expect(rows.map(r => r.querySelector(".usage-strip-name")?.textContent)).toEqual(["Codex", "Claude"]);

    const codexRow = rows[0];
    expect(codexRow.querySelector(".usage-strip-value")?.textContent).toBe("70%");
    expect(codexRow.querySelector(".usage-countdown")?.textContent).toBe("2h 0m");
    expect(codexRow.getAttribute("data-tone")).toBe("neutral");
    expect(codexRow.getAttribute("aria-label")).toBe("Codex usage, 5-hour limit 70%, Signed in");
    expect(within(codexRow).queryByLabelText("Weekly allowance below threshold")).toBeNull();

    const claudeRow = rows[1];
    expect(claudeRow.querySelector(".usage-strip-value")?.textContent).toBe("Awaiting");
    expect(claudeRow.querySelector(".usage-countdown")?.textContent).toBe("—");
    expect(claudeRow.getAttribute("data-tone")).toBe("neutral");
    expect(claudeRow.getAttribute("aria-label")).toBe("Claude usage, 7-day limit Awaiting update, Signed in");
    expect(claudeRow.getAttribute("aria-label")).not.toContain("3%");
    expect(within(claudeRow).queryByLabelText("Weekly allowance below threshold")).toBeNull();

    fireEvent.focus(claudeRow);
    const tip = await screen.findByRole("tooltip");
    expect(tip.textContent).toContain("7-day limit · Awaiting update");
    expect(tip.textContent).not.toContain("3%");
  });

  it("prefers a live count-only governing window over an expired percentage window, while keeping a live percentage ahead of count-only", () => {
    const t = Math.floor(Date.now() / 1000);
    usage.accounts = [
      account("agy", {
        slot: 1,
        observed_at: t,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 3, remaining_amount: null, resets_at: t - 10 },
          { key: "five_hour", label: "5-hour calls", weekly: false, percent_left: null, remaining_amount: 9, resets_at: null },
        ],
      }),
      account("glm", {
        slot: 1,
        observed_at: t,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 34, remaining_amount: null, resets_at: t + 7230 },
          { key: "five_hour", label: "5-hour calls", weekly: false, percent_left: null, remaining_amount: 9, resets_at: null },
        ],
      }),
    ];

    render(<UsageStrip />);
    const agyRow = screen.getByRole("button", { name: "agy usage, 5-hour calls 9 left, Signed in" });
    expect(agyRow.querySelector(".usage-strip-value")?.textContent).toBe("9 left");
    expect(agyRow.querySelector(".usage-countdown")?.textContent).toBe("—");
    expect(agyRow.getAttribute("data-tone")).toBe("neutral");
    expect(agyRow.getAttribute("aria-label")).not.toContain("3%");
    expect(within(agyRow).queryByLabelText("Weekly allowance below threshold")).toBeNull();

    const glmRow = screen.getByRole("button", { name: "GLM usage, 7-day limit 34%, Signed in" });
    expect(glmRow.querySelector(".usage-strip-value")?.textContent).toBe("34%");
    expect(glmRow.getAttribute("data-tone")).toBe("warn");
  });

  it("renders stale and read-failed readings in neutral tone without live alerts while preserving last-known status", () => {
    const t = Math.floor(Date.now() / 1000);
    usage.accounts = [
      account("claude", {
        slot: 1,
        stale: true,
        observed_at: t - 3600,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 5, remaining_amount: null, resets_at: t + 3600 },
        ],
      }),
      account("codex", {
        slot: 1,
        stale: true,
        observed_at: t - 3600,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 5, remaining_amount: null, resets_at: t - 10 },
        ],
      }),
    ];

    const view = render(<UsageStrip />);
    const claudeRow = screen.getByRole("button", { name: "Claude usage, 7-day limit 5%, Last known" });
    expect(claudeRow.getAttribute("data-tone")).toBe("neutral");
    expect(claudeRow.querySelector(".usage-countdown")?.textContent).toBe("Last known");
    expect(within(claudeRow).queryByLabelText("Weekly allowance below threshold")).toBeNull();

    const codexRow = screen.getByRole("button", { name: "Codex usage, 7-day limit Awaiting update, Last known" });
    expect(codexRow.getAttribute("data-tone")).toBe("neutral");
    expect(codexRow.querySelector(".usage-strip-value")?.textContent).toBe("Awaiting");
    expect(codexRow.querySelector(".usage-countdown")?.textContent).toBe("Last known");
    expect(within(codexRow).queryByLabelText("Weekly allowance below threshold")).toBeNull();

    // Also verify transport readFailed suppresses live tone and bell even when account.stale is false.
    (usage as { readFailed?: boolean }).readFailed = true;
    usage.accounts = [
      account("claude", {
        slot: 1,
        stale: false,
        observed_at: t - 60,
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 5, remaining_amount: null, resets_at: t + 3600 },
        ],
      }),
    ];
    try {
      view.rerender(<UsageStrip />);
      const failedRow = screen.getByRole("button", { name: "Claude usage, 7-day limit 5%, Last known" });
      expect(failedRow.getAttribute("data-tone")).toBe("neutral");
      expect(failedRow.querySelector(".usage-countdown")?.textContent).toBe("Last known");
      expect(within(failedRow).queryByLabelText("Weekly allowance below threshold")).toBeNull();
    } finally {
      (usage as { readFailed?: boolean }).readFailed = false;
    }
  });
});

describe("Claude sign-out advisory and unknown-impact gate", () => {
  it("shows an explicitly unverified provider-wide advisory with formatted presence labels before removal, then a dismissible preflight list", async () => {
    usage.listActiveAgents.mockResolvedValueOnce({
      status: "available",
      agents: [
        { name: "scribe", agentId: "a_scribe", sessionId: "s_scribe", presence: "online", project: "lens" },
        { name: "sage", agentId: "a_sage", sessionId: "s_sage", presence: "busy", project: "" },
      ],
    });
    render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
    const claude = within(screen.getByRole("region", { name: "Claude" }));

    fireEvent.click(claude.getByRole("button", { name: "Remove Claude account 1" }));
    await claude.findByText("2 active Claude agents detected");
    expect(usage.listActiveAgents).toHaveBeenCalledWith("claude");
    expect(claude.getByText(/clears only Lens's saved credential and does not stop running agents/i)).toBeTruthy();
    expect(claude.getByText(/cannot verify which Claude account each agent uses/i)).toBeTruthy();
    expect(claude.queryByText(/will stop or need sign-in/i)).toBeNull();
    expect(claude.getByText("scribe")).toBeTruthy();
    expect(claude.getByText("Online")).toBeTruthy();
    expect(claude.getByText("sage")).toBeTruthy();
    expect(claude.getByText("Busy")).toBeTruthy();
    expect(usage.removeAccount).not.toHaveBeenCalled();

    fireEvent.click(claude.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(usage.removeAccount).toHaveBeenCalledWith("claude", 1, "local-v1"));

    await claude.findByText("Active Claude agents from preflight check:");
    expect(claude.getByText(/Lens removed only its saved login and cannot verify which account each agent uses/i)).toBeTruthy();
    expect(claude.getByText("scribe")).toBeTruthy();
    expect(claude.getByText("sage")).toBeTruthy();

    fireEvent.click(claude.getByRole("button", { name: "Dismiss" }));
    expect(claude.queryByText("Active Claude agents from preflight check:")).toBeNull();
  });

  it("uses singular wording when 1 Claude agent is detected", async () => {
    usage.listActiveAgents.mockResolvedValueOnce({
      status: "available",
      agents: [{ name: "scribe", agentId: "a_scribe", sessionId: "s_scribe", presence: "online", project: "" }],
    });
    render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
    const claude = within(screen.getByRole("region", { name: "Claude" }));

    fireEvent.click(claude.getByRole("button", { name: "Remove Claude account 1" }));
    await claude.findByText("1 active Claude agent detected");
    expect(claude.getByText("scribe")).toBeTruthy();
    expect(claude.getByText("Online")).toBeTruthy();
  });

  it("keeps multi-account slot 2 removal explicitly provider-wide and formats health labels instead of raw wire values", async () => {
    usage.accounts = [
      account("claude", { slot: 1, connected: true, account_version: "local-v1" }),
      account("claude", { slot: 2, connected: true, account_version: "local-v2" }),
    ];
    usage.listActiveAgents.mockResolvedValueOnce({
      status: "available",
      agents: [
        { name: "setup-bot", agentId: "a_setup", sessionId: "s_setup", presence: "needs_setup", project: "" },
        { name: "hung-bot", agentId: "a_hung", sessionId: "s_hung", presence: "not_responding", project: "" },
      ],
    });
    render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
    const claude = within(screen.getByRole("region", { name: "Claude" }));

    fireEvent.click(claude.getByRole("button", { name: "Remove Claude account 2" }));
    await claude.findByText("2 active Claude agents detected");
    expect(claude.getByText(/cannot verify which Claude account each agent uses/i)).toBeTruthy();
    expect(claude.queryByText(/will stop or need sign-in/i)).toBeNull();
    expect(claude.getByText("Needs setup")).toBeTruthy();
    expect(claude.getByText("Not responding")).toBeTruthy();
    expect(claude.queryByText("needs_setup")).toBeNull();
    expect(claude.queryByText("not_responding")).toBeNull();

    fireEvent.click(claude.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(usage.removeAccount).toHaveBeenCalledWith("claude", 2, "local-v2"));
    await claude.findByText("Active Claude agents from preflight check:");
    expect(claude.getByText("Needs setup")).toBeTruthy();
    expect(claude.getByText("Not responding")).toBeTruthy();
    expect(claude.queryByText("needs_setup")).toBeNull();
    expect(claude.queryByText("not_responding")).toBeNull();
  });

  it("retains ordinary unblocked removal on verified empty inventory or non-Claude providers", async () => {
    usage.listActiveAgents.mockResolvedValueOnce({ status: "available", agents: [] });
    render(<CliProxyPage section="accounts" onSection={vi.fn()} />);

    const claude = within(screen.getByRole("region", { name: "Claude" }));
    fireEvent.click(claude.getByRole("button", { name: "Remove Claude account 1" }));
    await waitFor(() => expect(usage.listActiveAgents).toHaveBeenCalledWith("claude"));
    expect(claude.getByText("Remove this login from Lens?")).toBeTruthy();
    expect(claude.queryByText(/active Claude agent/i)).toBeNull();
    expect((claude.getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(claude.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(usage.removeAccount).toHaveBeenCalledWith("claude", 1, "local-v1"));
    expect(claude.queryByText(/preflight check/i)).toBeNull();

    usage.listActiveAgents.mockClear();
    const codex = within(screen.getByRole("region", { name: "Codex" }));
    fireEvent.click(codex.getByRole("button", { name: "Remove Codex account 1" }));
    expect(codex.getByText("Remove this login from Lens?")).toBeTruthy();
    expect(codex.queryByText(/active Claude agent/i)).toBeNull();
    expect(usage.listActiveAgents).not.toHaveBeenCalled();
  });

  it.each([
    ["unavailable status", () => usage.listActiveAgents.mockResolvedValueOnce({ status: "unavailable", reason: "gateway_unavailable", agents: [] })],
    ["rejected request", () => usage.listActiveAgents.mockRejectedValueOnce(new Error("gateway offline"))],
    ["malformed payload", () => usage.listActiveAgents.mockResolvedValueOnce({ agents: [] })],
  ])("preserves explicit unknown state and blocks unacknowledged removal on %s", async (_label, setupMock) => {
    setupMock();
    render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
    const claude = within(screen.getByRole("region", { name: "Claude" }));

    fireEvent.click(claude.getByRole("button", { name: "Remove Claude account 1" }));
    await claude.findByText("Active Claude agent status unavailable");
    const confirmRemove = claude.getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(confirmRemove.disabled).toBe(true);
    fireEvent.click(confirmRemove);
    expect(usage.removeAccount).not.toHaveBeenCalled();

    // Explicit unknown-impact acknowledgement unlocks removal cleanly.
    const ack = claude.getByRole("checkbox", { name: "Remove without active-agent check" });
    fireEvent.click(ack);
    expect((claude.getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(claude.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(usage.removeAccount).toHaveBeenCalledWith("claude", 1, "local-v1"));
    expect(claude.queryByText(/preflight check/i)).toBeNull();
  });

  it("allows retrying an unavailable active-agent check to recover ordinary removal", async () => {
    usage.listActiveAgents
      .mockResolvedValueOnce({ status: "unavailable", reason: "gateway_unavailable", agents: [] })
      .mockResolvedValueOnce({ status: "available", agents: [] });
    render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
    const claude = within(screen.getByRole("region", { name: "Claude" }));

    fireEvent.click(claude.getByRole("button", { name: "Remove Claude account 1" }));
    await claude.findByText("Active Claude agent status unavailable");
    expect((claude.getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(claude.getByRole("button", { name: "Retry check" }));
    await waitFor(() => expect(claude.queryByText("Active Claude agent status unavailable")).toBeNull());
    expect((claude.getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(claude.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(usage.removeAccount).toHaveBeenCalledWith("claude", 1, "local-v1"));
  });

  it("treats a missing listActiveAgents port as unavailable rather than proven empty", async () => {
    const saved = usage.listActiveAgents;
    (usage as { listActiveAgents?: unknown }).listActiveAgents = undefined;
    try {
      render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
      const claude = within(screen.getByRole("region", { name: "Claude" }));

      fireEvent.click(claude.getByRole("button", { name: "Remove Claude account 1" }));
      await claude.findByText("Active Claude agent status unavailable");
      expect((claude.getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(true);
      expect(usage.removeAccount).not.toHaveBeenCalled();
    } finally {
      usage.listActiveAgents = saved;
    }
  });

  it("disables Remove while checking active Claude agents and does not show preflight list when removeAccount fails", async () => {
    let release!: (result: { status: "available"; agents: { name: string; agentId: string; sessionId: string; presence: string; project: string }[] }) => void;
    usage.listActiveAgents.mockImplementationOnce(
      () => new Promise(resolve => { release = resolve; }),
    );
    usage.removeAccount.mockRejectedValueOnce(new Error("Account changed. Confirm removal again."));
    render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
    const claude = within(screen.getByRole("region", { name: "Claude" }));

    fireEvent.click(claude.getByRole("button", { name: "Remove Claude account 1" }));
    const confirmRemove = claude.getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(confirmRemove.disabled).toBe(true);

    release({ status: "available", agents: [{ name: "scribe", agentId: "a_scribe", sessionId: "s_scribe", presence: "online", project: "" }] });
    await claude.findByText("1 active Claude agent detected");
    expect((claude.getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(claude.getByRole("button", { name: "Remove" }));
    await claude.findByText("Account changed. Confirm removal again.");
    expect(claude.queryByText(/preflight check/i)).toBeNull();
  });

  it("does not trigger Claude active-agents warning when removing an unconnected empty slot", async () => {
    usage.accounts = [
      account("claude", { slot: 1, connected: true }),
      account("claude", { slot: 2, connected: false, account_version: null, auth_state: "not_seen", windows: [] }),
    ];
    render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
    const claude = within(screen.getByRole("region", { name: "Claude" }));

    fireEvent.click(claude.getByRole("button", { name: "Remove Claude account 2" }));
    expect(usage.listActiveAgents).not.toHaveBeenCalled();
    expect(claude.getByText("Remove this login from Lens?")).toBeTruthy();
    expect(claude.queryByText(/active Claude agent/i)).toBeNull();
    fireEvent.click(claude.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(usage.removeAccount).toHaveBeenCalledWith("claude", 2, null));
    expect(claude.queryByText(/preflight check/i)).toBeNull();
  });

  it("keeps CliProxySurface section switches in-pane when docked in a non-main region or floating, while main uses navigation.to", () => {
    const updateContractParams = vi.fn();
    const updatePaneParams = vi.fn();
    const Surface = CliProxySurface as React.ComponentType<any>;
    const makeContract = (regionId: string, frame: string) => ({
      params: { section: "usage" },
      chrome: { regionId, frame },
      capabilities: { layout: { available: true } },
      actions: { updateParams: updateContractParams },
    });

    const { rerender } = render(
      <Surface
        contract={makeContract("right", "tile")}
        pane={{ slot: "right", params: { section: "usage" } }}
        updateParams={updatePaneParams}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Accounts/ }));
    expect(updateContractParams).toHaveBeenCalledWith({ section: "accounts" });
    expect(navigate).not.toHaveBeenCalled();

    updateContractParams.mockClear();
    rerender(
      <Surface
        contract={makeContract("main", "floating")}
        pane={{ slot: "main", params: { section: "usage" } }}
        updateParams={updatePaneParams}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Accounts/ }));
    expect(updateContractParams).toHaveBeenCalledWith({ section: "accounts" });
    expect(navigate).not.toHaveBeenCalled();

    updateContractParams.mockClear();
    rerender(
      <Surface
        contract={makeContract("main", "tile")}
        pane={{ slot: "main", params: { section: "usage" } }}
        updateParams={updatePaneParams}
      />,
    );
    // In main, section navigation moves to the contextual left rail (CliManagerRail)
    // and the center body renders in single-column mode without a duplicate inline nav.
    expect(document.querySelector(".usage-page.is-solo")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "CLI Manager sections" })).toBeNull();
  });

  it("renders card-shaped placeholders while accounts and usage load without flashing empty vendor sections", () => {
    usage.accounts = [];
    usage.loading = true;
    usage.error = null;
    try {
      const { rerender } = render(<CliProxyPage section="accounts" onSection={vi.fn()} />);
      const accountsStatus = screen.getByRole("status");
      expect(accountsStatus.getAttribute("aria-busy")).toBe("true");
      expect(accountsStatus.getAttribute("data-shape")).toBe("cards");
      expect(accountsStatus.textContent).toContain("Loading accounts…");
      expect(screen.queryByRole("region", { name: "Claude" })).toBeNull();

      rerender(<CliProxyPage section="usage" onSection={vi.fn()} />);
      const usageStatus = screen.getByRole("status");
      expect(usageStatus.getAttribute("aria-busy")).toBe("true");
      expect(usageStatus.getAttribute("data-shape")).toBe("cards");
      expect(usageStatus.textContent).toContain("Checking usage…");
    } finally {
      usage.loading = false;
    }
  });
});
