// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postcss from "postcss";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { ChatProfileAddOnCapability } from "@/ui/workbench/contracts";
import type { UsageAccount } from "@/ports/usage/UsagePort";
import type { UsageTransport } from "@/runtime/types/usage";
import { UsageStore } from "@/stores/usage/usageStore";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInBar as ComposerInput, describeDesigns, openComposerMenu, press } from "@/testing/composerDesigns";
import { ProviderLogo } from "@/ui/components/ProviderLogo";

const { providerPort, usageState } = vi.hoisted(() => ({
  providerPort: {
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
    getSubscriptionUsage: vi.fn().mockResolvedValue({
      available: true,
      provider: "codex",
      buckets: [{ label: "Weekly", utilization_pct: 40, resets_at: null }],
    }),
  },
  usageState: {
    accounts: [] as UsageAccount[],
    warn: 40,
    alert: 15,
    loading: false,
    error: null as string | null,
    readFailed: false,
  },
}));
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => providerPort,
}));
vi.mock("@/ports/usage/UsagePort", () => ({
  useUsage: () => usageState,
}));
vi.mock("@/stores/userActions", () => ({
  fireUserAction: (action: () => unknown) => action(),
  surfaceUserActionError: vi.fn(),
}));

function contract(
  telemetry?: {
    context: {
      state: string;
      remainingPercent?: number;
      summary?: string;
      note?: string;
    };
    usage: {
      state: string;
      observedAtMs?: number;
      scopeLabel?: string;
      scope?: string;
      note?: string;
      windows: {
        id: string;
        label: string;
        remainingPercent?: number;
        usedPercent?: number;
        resetsAt?: string;
        summary?: string;
      }[];
    };
    subscribeAccountLabel?: (publish: (account: { label: string; unreported?: boolean; note?: string; warning?: string }) => void) => () => void;
    usageVendor?: "claude" | "codex" | "agy" | "opencode-go" | "glm";
  },
  profile = false,
) {
  const base = createChatPlaneContract().buildConversation({
    identity: { chatId: "telemetry-test", scope: "primary" },
    transcript: { messages: [], rows: [] },
    composer: { inFlight: false, submit: vi.fn(), stop: vi.fn() },
  });
  return {
    ...base,
    addOns: {
      ...base.addOns,
      telemetry,
      ...(profile
        ? {
            profile: {
              available: true as const,
              activeProfile: { bundle: { provider: "codex:model" } } as never,
              activeModel: null,
              apiMode: "stream" as const,
              refreshProfiles() {},
              setApiMode() {},
              setModel() {},
              switchProfile() {},
            },
          }
        : {}),
    },
  };
}

function modelComposer(profile: Partial<ChatProfileAddOnCapability>, chatId = "model-test", submit = vi.fn()) {
  const chat = createChatPlaneContract().buildConversation({
    identity: { chatId, scope: "primary" },
    transcript: { messages: [], rows: [] },
    composer: { submit },
    addOns: { profile: {
      activeModel: { provider: "opaque/current", reasoningEffort: "auto" },
      activeProfile: null, apiMode: "stream", listModelGroups: async () => [],
      refreshProfiles() {}, setApiMode() {}, setModel() {}, switchProfile() {},
      ...profile,
    } },
  });
  return <ChatContractProvider contract={chat}><ComposerInput value="Unsent draft" /></ChatContractProvider>;
}

describeDesigns("ComposerInput context and usage affordance", (design) => {
  /** Opens the limits: from the ring of that name, or from the row that says how much is left. */
  const openLimits = async (name: string) => {
    if (design === "today") fireEvent.click(screen.getByRole("button", { name }));
    else await press(design, "limits");
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    usageState.accounts = [];
    usageState.error = null;
    usageState.readFailed = false;
    usageState.loading = false;
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("places supplied context in the same trailing control group as native usage", async () => {
    const view = render(<ChatContractProvider contract={contract({
      context: { state: "Estimated", remainingPercent: 84 },
      usage: { state: "Live", windows: [] },
    })}><ComposerInput /></ChatContractProvider>);
    if (design === "framed") {
      // Enough room is left, so nothing under the box speaks of it.
      expect(document.querySelector(".lens-composer-under [data-odd]")).toBeNull();
      expect((await openComposerMenu()).getByText("≈84% left")).toBeTruthy();
      return;
    }
    const ring = screen.getByRole("button", { name: "Context remaining · 84% · Estimated" });
    const spacer = view.container.querySelector(".lens-composer-chrome > .u-flex-1")!;
    expect(spacer.compareDocumentPosition(ring) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const send = view.container.querySelector(".lens-composer-send-slot")!;
    expect(ring.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(["openai", "claude"])("reuses the native composer %s logo for an opaque reported model", brand => {
    const base = contract(undefined, true);
    const profile = {
      available: true as const,
      activeModel: { provider: "opaque-native-model", reasoningEffort: "auto" as const },
      activeModelBrand: brand, activeModelDescription: "configured",
      desiredModel: null, activeProfile: null, apiMode: "stream" as const,
      listModelGroups: async () => [],
      refreshProfiles() {}, setApiMode() {}, setModel() {}, switchProfile() {},
    };
    const view = render(<>
      <div data-testid="reference-logo"><ProviderLogo providerKey={`${brand}:opaque-native-model`} size={14} /></div>
      <ChatContractProvider contract={{ ...base, addOns: { ...base.addOns, profile } }}><ComposerInput /></ChatContractProvider>
    </>);
    const chip = screen.getByRole("button", { name: "opaque-native-model" });
    expect(chip.querySelector("svg[width='14']")?.outerHTML).toBe(
      screen.getByTestId("reference-logo").firstElementChild!.outerHTML,
    );
    expect(chip.className).toContain("lens-composer-chip");
    expect(providerPort.listProviders).not.toHaveBeenCalled();
    view.rerender(<ChatContractProvider contract={{ ...base, addOns: { ...base.addOns,
      profile: { ...profile, activeModel: null, activeModelBrand: undefined },
    } }}><ComposerInput /></ChatContractProvider>);
    expect(screen.queryByRole("button", { name: "opaque-native-model" })).toBeNull();
  });

  it("does not copy active branding onto an unknown next-turn model", () => {
    const base = contract(undefined, true);
    render(<ChatContractProvider contract={{ ...base, addOns: { ...base.addOns,
      profile: { available: true, activeModel: { provider: "current-model", reasoningEffort: "auto" },
        activeModelBrand: "claude", desiredModel: { provider: "next-model", reasoningEffort: "auto" },
        activeProfile: null, apiMode: "stream", listModelGroups: async () => [],
        refreshProfiles() {}, setApiMode() {}, setModel() {}, switchProfile() {},
      },
    } }}><ComposerInput /></ChatContractProvider>);
    expect(screen.getByRole("button", { name: "next-model" }).querySelector("svg[width='14']")).toBeNull();
  });

  it.each([
    ["configured", "Configured Current Model."],
    ["response-reported", "Running Current Model (response-reported)."],
  ])("keeps %s evidence in the next-turn choice's tooltip and accessible text", (_evidence, current) => {
    const title = `Selected Next Model for the next turn. ${current}`;
    render(modelComposer({
      desiredModel: { provider: "opaque/next", reasoningEffort: "auto" },
      presentation: { label: "Next Model", title, readOnly: false },
    }));
    const chip = screen.getByText("Next Model").closest("button")!;
    expect(chip.title).toBe(title);
    expect(screen.queryByRole("button", { description: title }) ??
      screen.getByRole("button", { name: title })).toBe(chip);
  });

  it("shows a read-only model label and provider title without a switch action", () => {
    const title = "Configured Current Model. Model selection is read-only here.";
    const listModelGroups = vi.fn(async () => []);
    render(modelComposer({
      activeModel: null, listModelGroups,
      presentation: { label: "Current Model", title, readOnly: true },
    }));
    const chip = screen.getByTitle(title);
    expect(chip.textContent).toContain("Current Model");
    expect(chip.closest("button, [role=button], [aria-haspopup]")).toBeNull();
    expect(chip.querySelector(".lucide-chevron-down")).toBeNull();
    fireEvent.click(chip);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(listModelGroups).not.toHaveBeenCalled();
    expect(providerPort.listProviders).not.toHaveBeenCalled();
  });

  it.each([
    ["focus", "recovery", "owner-a"], ["hover", "owner change", "owner-b"],
  ])("explains a closed catalog failure on %s and clears its warning on %s", async (interaction, _change, nextOwner) => {
    const reason = "Model catalog unavailable.";
    const submit = vi.fn();
    const setModel = vi.fn();
    const listModelGroups = vi.fn(async () => []);
    const profile = { setModel, listModelGroups, presentation: {
      label: "Current Model", title: "Configured Current Model.", readOnly: true,
    } };
    const view = render(modelComposer({
      ...profile, presentation: { ...profile.presentation, catalogWarning: reason },
    }, "owner-a", submit));
    expect(screen.getByText("Current Model")).toBeTruthy();
    const warning = screen.getByRole("img", { name: /catalog/i });
    expect(warning.tabIndex).toBe(0);
    expect(warning.querySelector("svg")?.style.color).toBe("var(--lens-warning)");
    if (interaction === "focus") {
      act(() => warning.focus());
      expect(document.activeElement).toBe(warning);
    } else {
      fireEvent.pointerMove(warning);
    }
    expect((await screen.findByRole("tooltip", { hidden: true }, { timeout: 2000 })).textContent).toContain(reason);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    expect(setModel).not.toHaveBeenCalled();
    expect(listModelGroups).not.toHaveBeenCalled();
    expect(providerPort.listProviders).not.toHaveBeenCalled();

    view.rerender(modelComposer(profile, nextOwner, submit));
    expect(screen.getByText("Current Model")).toBeTruthy();
    expect(screen.queryByRole("img", { name: /catalog/i })).toBeNull();
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
  });

  it("shows the reported model in the dropdown trigger independently of catalog availability", async () => {
    const base = contract(undefined, true);
    render(<ChatContractProvider contract={{ ...base, addOns: { ...base.addOns,
      profile: { available: true, activeModel: { provider: "gpt-6-astra", reasoningEffort: "auto" },
        activeModelDescription: "configured", desiredModel: null, activeProfile: null, apiMode: "stream",
        listModelGroups: async () => { throw new Error("catalog offline"); },
        refreshProfiles() {}, setApiMode() {}, setModel() {}, switchProfile() {},
      },
    } }}><ComposerInput /></ChatContractProvider>);
    const chip = screen.getByRole("button", { name: /gpt-6-astra/ });
    expect(chip.title).toContain("configured");
    expect(chip.title).not.toContain("Running");
    fireEvent.pointerDown(chip, { button: 0, ctrlKey: false });
    fireEvent.click(chip);
    expect(await screen.findByText("Could not load model choices")).toBeTruthy();
    expect(screen.queryByText("No models available")).toBeNull();
    expect(providerPort.listProviders).not.toHaveBeenCalled();
  });

  it.each([[100, "ok"], [31, "ok"], [30, "warn"], [11, "warn"], [10, "danger"], [0, "danger"]] as const)(
    "signals context pressure with %s percent remaining",
    (remainingPercent, level) => {
      render(<ChatContractProvider contract={contract({
        context: { state: "Estimated", remainingPercent },
        usage: { state: "Live", windows: [] },
      })}><ComposerInput /></ChatContractProvider>);
      if (design === "framed") {
        const words = screen.queryByRole("button", { name: `${remainingPercent}% left` });
        expect(words?.getAttribute("data-level") ?? null).toBe(remainingPercent < 25 ? level : null);
        return;
      }
      expect(screen.getByRole("button", { name: `Context remaining · ${remainingPercent}% · Estimated` }).getAttribute("data-level")).toBe(level);
    },
  );

  it("keeps semantic ring colors while hovered, with neutral unknown context", () => {
    const css = postcss.parse(readFileSync(join(process.cwd(), "src/ui/features/chat/composer/composer.css"), "utf8"));
    const color = (selector: string) => {
      let value: string | undefined;
      css.walkRules(selector, rule => { rule.walkDecls("color", declaration => { value = declaration.value; }); });
      return value;
    };
    expect(color('.lens-composer-usage-ring[data-level="ok"]')).toBe("var(--lens-good)");
    expect(color('.lens-composer-usage-ring[data-level="warn"]')).toBe("var(--lens-warning)");
    expect(color('.lens-composer-usage-ring[data-level="danger"]')).toBe("var(--lens-danger)");
    expect(color(".lens-composer-usage-ring")).toBe("var(--lens-text-muted)");
    expect(color(".lens-composer-usage-ring:hover")).toBeUndefined();
  });

  // story 2: one composer for every chat (the slim variant retired).
  it(
    "uses supplied context percentage and opens account usage without a profile",
    async () => {
      render(
        <ChatContractProvider
          contract={contract({
            context: {
              state: "Estimated",
              remainingPercent: 84,
              summary: "42,000 of 200,000 tokens",
              note: "Last reported estimate",
            },
            usage: {
              state: "Live",
              scope: "Account · Codex",
              windows: [
                {
                  id: "weekly",
                  label: "Weekly",
                  remainingPercent: 57,
                  usedPercent: 43,
                  resetsAt: new Date(Date.now() + 60_000).toISOString(),
                },
              ],
            },
          })}
        >
          <ComposerInput />
        </ChatContractProvider>,
      );
      if (design === "today") {
        const ring = screen.getByRole("button", { name: "Context remaining · 84% · Estimated" });
        expect(ring.querySelectorAll("circle")).toHaveLength(2);
      }
      await openLimits("Context remaining · 84% · Estimated");
      expect(await screen.findByText("Usage limits")).toBeTruthy();
      expect(screen.getByTitle("Account · Codex")).toBeTruthy();
      expect(screen.getByText("57%")).toBeTruthy();
      expect(screen.getByText("≈84%")).toBeTruthy();
      expect(screen.queryByText("Details")).toBeNull();
      expect(document.querySelector(".lens-composer-telemetry details")).toBeNull();
      expect(screen.getByText("Remaining").getAttribute("title")).toBe("Live");
      expect(
        screen.getByTitle("Estimated · 42,000 of 200,000 tokens · Last reported estimate"),
      ).toBeTruthy();
      expect(screen.getByText(/resets /i)).toBeTruthy();
      expect(providerPort.getSubscriptionUsage).not.toHaveBeenCalled();
    },
  );

  it.each([
    "Not reported",
    "Stale",
    "Disconnected",
    "Unavailable",
    "Awaiting snapshot",
  ])(
    "keeps %s explicit, with no filled ring or global fallback",
    async (state) => {
      render(
        <ChatContractProvider
          contract={contract(
            { context: { state }, usage: { state, windows: [] } },
            true,
          )}
        >
          <ComposerInput />
        </ChatContractProvider>,
      );
      if (design === "today") {
        const ring = screen.getByRole("button", { name: `Context remaining · ${state}` });
        expect(ring.querySelectorAll("circle")).toHaveLength(1);
      } else {
        const menu = await openComposerMenu();
        expect(menu.getByRole("menuitem", { name: /Context and limits/ }).textContent).toContain(state);
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      }
      await openLimits(`Context remaining · ${state}`);
      await screen.findByText("Usage limits");
      expect(screen.getAllByText(state).length).toBeGreaterThan(0);
      expect(screen.getByText("No usage limits reported")).toBeTruthy();
      expect(screen.queryByText("Usage limits not supported by this harness")).toBeNull();
      expect(screen.queryByText("0% remaining")).toBeNull();
      expect(providerPort.getSubscriptionUsage).not.toHaveBeenCalled();
    },
  );

  it("distinguishes Not supported from Not reported for usage limits", async () => {
    render(
      <ChatContractProvider
        contract={contract(
          { context: { state: "Not supported" }, usage: { state: "Not supported", windows: [] } },
          true,
        )}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Not supported");
    await screen.findByText("Usage limits");
    expect(screen.getByText("Usage limits not supported by this harness")).toBeTruthy();
    expect(screen.queryByText("No usage limits reported")).toBeNull();
    expect(screen.getAllByText("Not supported")).toHaveLength(2);
    expect(providerPort.getSubscriptionUsage).not.toHaveBeenCalled();
  });

  it.each([
    { id: "quantity", label: "Requests", summary: "42 requests remaining" },
    { id: "overage", label: "Weekly", usedPercent: 150, summary: "150% used" },
    {
      id: "zero",
      label: "Daily",
      remainingPercent: 0,
      summary: "0% remaining",
    },
    {
      id: "fraction",
      label: "Hourly",
      remainingPercent: 89.5,
      summary: "90% remaining",
    },
  ])(
    "renders one accurate value for $id without invented quantity percentages",
    async (window) => {
      render(
        <ChatContractProvider
          contract={contract({
            context: { state: "Estimated", remainingPercent: 89.5 },
            usage: {
              state: "Live",
              windows: [{ ...window, resetsAt: "9007199254740991 ms" }],
            },
          })}
        >
          <ComposerInput />
        </ChatContractProvider>,
      );
      await openLimits("Context remaining · 89.5% · Estimated");
      await screen.findByText("Usage limits");
      const bar = screen
        .getByText(window.label)
        .closest(".lens-composer-usage-bar")!;
      expect(bar.textContent).toContain(window.summary.replace(" remaining", ""));
      expect(bar.textContent).not.toContain("Not reported");
      expect(bar.querySelectorAll(".lens-composer-usage-track")).toHaveLength(
        window.id === "quantity" ? 0 : 1,
      );
      expect(screen.getByText("resets 9007199254740991 ms")).toBeTruthy();
      expect(bar.textContent).not.toContain("remaining remaining");
    },
  );

  it("retains provider subscription polling when telemetry is omitted", async () => {
    render(
      <ChatContractProvider contract={contract(undefined, true)}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    await waitFor(() =>
      expect(providerPort.getSubscriptionUsage).toHaveBeenCalledWith(
        "codex:model",
      ),
    );
    if (design === "framed") {
      await press(design, "limits");
      expect((await screen.findByRole("dialog")).textContent).toContain("Weekly");
      return;
    }
    expect(
      await screen.findByRole("button", {
        name: "Subscription utilization · 40%",
      }),
    ).toBeTruthy();
  });

  function vendorAccount(provider: UsageAccount["provider"], overrides: Partial<UsageAccount> = {}): UsageAccount {
    const now = Math.floor(Date.now() / 1000);
    return {
      provider,
      slot: 1,
      enabled: true,
      connected: true,
      account_version: "v1",
      stale: false,
      auth_state: "ok",
      observed_at: now,
      next_check_at: now + 300,
      plan: "Pro",
      reset_credits: null,
      history: [],
      windows: [
        { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 5, remaining_amount: null, resets_at: now + 64 * 3600 },
      ],
      ...overrides,
    };
  }

  it("subscribes to account context only in the open popover and clears it across session switches", async () => {
    const close = vi.fn();
    const subscribe = vi.fn((publish: (account: { label: string; unreported?: boolean; note?: string }) => void) => {
      publish({ label: "Running account not reported", unreported: true, note: "Set to work · hello@example.org" });
      return close;
    });
    const ring = (show: boolean) => (
      <ChatContractProvider contract={contract({
        context: { state: "Live" },
        usage: { state: "Live", scopeLabel: "Account", windows: [{ id: "week", label: "Week" }] },
        subscribeAccountLabel: show ? subscribe : undefined,
      })}>
        <ComposerInput />
      </ChatContractProvider>
    );
    const view = render(ring(true));
    expect(subscribe).not.toHaveBeenCalled();
    await openLimits("Context remaining · Live");
    expect(await screen.findByText("Set to work · hello@example.org")).toBeTruthy();
    view.rerender(ring(false));
    expect(screen.queryByText(/hello@example.org/)).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("names whose limits Lens's own sign-in shows beside a session that runs on another account", async () => {
    usageState.accounts = [vendorAccount("codex")];
    const name = usageState.accounts[0]!.label?.trim() || `Account ${usageState.accounts[0]!.slot}`;
    render(
      <ChatContractProvider contract={contract({
        context: { state: "Live" },
        usage: { state: "Not reported", windows: [] },
        usageVendor: "codex",
        subscribeAccountLabel: (publish) => {
          publish({ label: "Running as someone@example.org", warning: "Set to work, running as someone@example.org" });
          return () => {};
        },
      })}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Live");
    expect(await screen.findByText("Running as someone@example.org")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Set to work, running as someone@example.org");
    expect(screen.getByText(name)).toBeTruthy();
  });

  it.each([["work", "work"], [null, "Account 1"]])("names a single fresh sign-in's limits (%s) even without an account line", async (label, shown) => {
    usageState.accounts = [vendorAccount("claude", { label, stale: false })];
    render(
      <ChatContractProvider contract={contract({
        context: { state: "Live" }, usage: { state: "Not reported", windows: [] }, usageVendor: "claude",
      })}>
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Live");
    expect(await screen.findByText(shown)).toBeTruthy();
    expect(screen.queryByTestId("composer-usage-login")).toBeNull();
    expect(screen.queryByText("Last known")).toBeNull();
  });

  it("prefers canonical telemetry.quota windows over account-wide vendor fallback", async () => {
    usageState.accounts = [vendorAccount("codex")];
    render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Estimated", remainingPercent: 84 },
          usage: {
            state: "Live",
            scopeLabel: "Account",
            windows: [{ id: "codex/primary", label: "5-hour", remainingPercent: 72 }],
          },
          usageVendor: "codex",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · 84% · Estimated");
    await screen.findByText("Usage limits");
    expect(screen.getByText("5-hour")).toBeTruthy();
    expect(screen.getByText("72%")).toBeTruthy();
    expect(screen.queryByText(/Account-wide/)).toBeNull();
  });

  it("shows labelled Account-wide fallback for 1 signed-in vendor account while keeping Context Not reported", async () => {
    usageState.accounts = [vendorAccount("claude")];
    render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    if (design === "today") {
      expect(screen.getByRole("button", { name: "Context remaining · Not reported" }).querySelectorAll("circle")).toHaveLength(1);
    }
    await openLimits("Context remaining · Not reported");
    await screen.findByText("Usage limits");
    expect(screen.getByText("· Account-wide")).toBeTruthy();
    expect(screen.getByText("Account-wide · not per agent")).toBeTruthy();
    expect(screen.getByText("7-day limit")).toBeTruthy();
    expect(screen.getByText("5%")).toBeTruthy();
    expect(screen.getByText(/resets /i)).toBeTruthy();
    expect(screen.getAllByText("Not reported").length).toBeGreaterThan(0);
    expect(providerPort.getSubscriptionUsage).not.toHaveBeenCalled();
  });

  it("renders all signed-in accounts cleanly labelled under Account-wide when vendor has 2+ accounts", async () => {
    const now = Math.floor(Date.now() / 1000);
    usageState.accounts = [
      vendorAccount("claude", {
        slot: 1,
        windows: [{ key: "seven_day", label: "7-day limit", weekly: true, percent_left: 5, remaining_amount: null, resets_at: now + 3600 }],
      }),
      vendorAccount("claude", {
        slot: 2,
        windows: [{ key: "five_hour", label: "5-hour limit", weekly: false, percent_left: 47, remaining_amount: null, resets_at: now + 1800 }],
      }),
    ];
    render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Not reported");
    await screen.findByText("Usage limits");
    expect(screen.getByText("Account-wide · not per agent")).toBeTruthy();
    expect(screen.getByText("Account 1")).toBeTruthy();
    expect(screen.getByText("Account 2")).toBeTruthy();
    expect(screen.getByText("5%")).toBeTruthy();
    expect(screen.getByText("47%")).toBeTruthy();
  });

  it("keeps unmatched, expired, disabled, or unknown-vendor sessions honest without cross-vendor leakage", async () => {
    usageState.accounts = [
      vendorAccount("claude", { auth_state: "expired" }),
      vendorAccount("codex", { enabled: false }),
      vendorAccount("opencode-go"),
    ];
    for (const [state, usageVendor] of [
      ["Not supported", undefined],
      ["Not reported", "claude"],
      ["Not reported", "codex"],
      ["Not reported", undefined],
    ] as const) {
      cleanup();
      render(
        <ChatContractProvider
          contract={contract({
            context: { state },
            usage: { state, windows: [] },
            ...(usageVendor ? { usageVendor } : {}),
          })}
        >
          <ComposerInput />
        </ChatContractProvider>,
      );
      await openLimits(`Context remaining · ${state}`);
      await screen.findByText("Usage limits");
      expect(screen.queryByText(/Account-wide/)).toBeNull();
      expect(screen.queryByText("7-day limit")).toBeNull();
    }
  });

  it("labels retained account-wide windows as Last known when stale or readFailed", async () => {
    usageState.accounts = [vendorAccount("claude", { stale: true })];
    render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Not reported");
    await screen.findByText("Usage limits");
    expect(screen.getAllByText("Last known").length).toBeGreaterThan(0);
    expect(screen.getByText("5%")).toBeTruthy();

    cleanup();
    usageState.accounts = [vendorAccount("claude", { stale: false })];
    usageState.readFailed = true;
    render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Not reported");
    await screen.findByText("Usage limits");
    expect(screen.getAllByText("Last known").length).toBeGreaterThan(0);
  });

  it("review: settings success cannot make a failed quota refresh current", async () => {
    const account = vendorAccount("claude", { stale: false });
    const dashboard = { accounts: [account], warn: 40, alert: 15 };
    const transport: UsageTransport = {
      dashboard: vi.fn().mockResolvedValue(dashboard),
      refresh: vi.fn().mockRejectedValue(new Error("vendor offline")),
      setEnabled: vi.fn().mockResolvedValue(dashboard),
      setThresholds: vi.fn().mockResolvedValue(dashboard),
      addAccount: vi.fn(),
      removeAccount: vi.fn(),
      beginSignIn: vi.fn(),
      completeSignIn: vi.fn(),
      cancelSignIn: vi.fn(),
      connectKey: vi.fn(),
      listActiveAgents: vi.fn(),
      redeemReset: vi.fn(),
    };
    const store = new UsageStore(transport);
    await store.setThresholds(40, 15);
    await store.refresh();
    Object.assign(usageState, store.snapshot());

    const view = render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Not reported");
    await screen.findByText("Usage limits");
    expect(screen.getAllByText("Last known").length).toBeGreaterThan(0);

    // Second successful settings write returns the same retained dashboard without a refresh.
    await store.setThresholds(35, 10);
    expect(store.snapshot().error).toBeNull();
    expect(store.snapshot().readFailed).toBe(true);
    Object.assign(usageState, store.snapshot());
    view.rerender(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(screen.getAllByText("Last known").length).toBeGreaterThan(0);
    expect(screen.queryByText("Remaining")).toBeNull();
    expect(screen.queryByText(/Account 1 · Signed in/)).toBeNull();
  });

  it("review: settings-only failure does not falsely label fresh quota Last known", async () => {
    const account = vendorAccount("claude", { stale: false });
    const dashboard = { accounts: [account], warn: 40, alert: 15 };
    const transport: UsageTransport = {
      dashboard: vi.fn().mockResolvedValue(dashboard),
      refresh: vi.fn().mockResolvedValue(dashboard),
      setEnabled: vi.fn().mockResolvedValue(dashboard),
      setThresholds: vi.fn().mockRejectedValue(new Error("disk busy")),
      addAccount: vi.fn(),
      removeAccount: vi.fn(),
      beginSignIn: vi.fn(),
      completeSignIn: vi.fn(),
      cancelSignIn: vi.fn(),
      connectKey: vi.fn(),
      listActiveAgents: vi.fn(),
      redeemReset: vi.fn(),
    };
    const store = new UsageStore(transport);
    await store.refresh();
    await expect(store.setThresholds(35, 10)).rejects.toThrow("Could not save usage settings.");
    expect(store.snapshot().error).toBe("Could not save usage settings.");
    expect(store.snapshot().readFailed).toBe(false);
    Object.assign(usageState, store.snapshot());

    render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Not reported");
    await screen.findByText("Usage limits");
    expect(screen.getByText("Remaining")).toBeTruthy();
    expect(screen.queryByText("Last known")).toBeNull();
  });

  it("ages the open quota card and clears only the window that resets", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: {
            state: "Live",
            observedAtMs: now - 15 * 60_000 + 1000,
            windows: [
              { id: "short", label: "5-hour", remainingPercent: 43.6,
                summary: "44% remaining", resetsAt: new Date(now + 60_000).toISOString() },
              { id: "week", label: "Weekly", remainingPercent: 81 },
            ],
          },
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Not reported");
    expect(screen.getByText("44%")).toBeTruthy();
    expect(screen.queryByText(/15m ago/)).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });

    expect(screen.getByText(/16m ago/)).toBeTruthy();
    expect(screen.queryByText("44%")).toBeNull();
    expect(screen.queryByTitle("44% remaining")).toBeNull();
    expect(screen.getByText("81%")).toBeTruthy();
    expect(screen.queryByText(/resets /i)).toBeNull();
  });

  it("review: an open fallback expires without a quota source update", async () => {
    vi.useFakeTimers();
    const start = new Date("2026-11-29T18:00:00.000Z").getTime();
    vi.setSystemTime(start);
    usageState.accounts = [
      vendorAccount("claude", {
        windows: [
          {
            key: "seven_day",
            label: "7-day limit",
            weekly: true,
            percent_left: 5,
            remaining_amount: null,
            resets_at: Math.floor((start + 1000) / 1000),
          },
        ],
      }),
    ];
    render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Not reported");
    expect(screen.getByText("Usage limits")).toBeTruthy();
    expect(screen.getByText("5%")).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(screen.queryByText("5%")).toBeNull();
    expect(screen.getByText("Awaiting")).toBeTruthy();
    expect(screen.queryByText(/resets /i)).toBeNull();
  });

  it("renders Awaiting without expired percentage when an account-wide window has already reset", async () => {
    const now = Math.floor(Date.now() / 1000);
    usageState.accounts = [
      vendorAccount("claude", {
        windows: [
          { key: "seven_day", label: "7-day limit", weekly: true, percent_left: 5, remaining_amount: null, resets_at: now - 60 },
        ],
      }),
    ];
    render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · Not reported");
    await screen.findByText("Usage limits");
    expect(screen.getByText("Awaiting")).toBeTruthy();
    expect(screen.queryByText("5%")).toBeNull();
    expect(screen.queryByText(/resets /i)).toBeNull();
  });

  it("omits any Details pull-down or disclosure toggle and exposes freshness via quiet hover titles", async () => {
    vi.useFakeTimers();
    const nowMs = new Date("2026-12-01T12:00:00.000Z").getTime();
    vi.setSystemTime(nowMs);
    const nowSec = Math.floor(nowMs / 1000);

    // 1. Canonical fresh telemetry with note
    const view = render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Live", remainingPercent: 90, note: "Reported 1m ago" },
          usage: {
            state: "Live",
            scopeLabel: "Account",
            scope: "Account limits · claude",
            note: "claude.quota · Reported 2026-12-01T11:58:00.000Z",
            windows: [{ id: "weekly", label: "Weekly", remainingPercent: 72 }],
          },
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    await openLimits("Context remaining · 90% · Live");
    expect(screen.getByText("Usage limits")).toBeTruthy();
    const popover = document.querySelector(".lens-composer-telemetry")!;
    expect(popover).toBeTruthy();
    expect(popover.querySelector("details, summary, [aria-expanded]")).toBeNull();
    expect(screen.queryByText("Details")).toBeNull();
    expect(screen.getByText("Remaining").getAttribute("title")).toBe(
      "Live · claude.quota · Reported 2026-12-01T11:58:00.000Z",
    );

    // 2. Fresh account-wide fallback
    usageState.accounts = [vendorAccount("claude", { observed_at: nowSec - 120, stale: false })];
    view.rerender(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(popover.querySelector("details, summary, [aria-expanded]")).toBeNull();
    expect(screen.queryByText("Details")).toBeNull();
    expect(screen.getByText("Remaining").getAttribute("title")).toBe(
      "Updated 2m ago (2026-12-01T11:58:00.000Z)",
    );
    expect(screen.getByText("7-day limit").closest(".lens-composer-usage-account")?.getAttribute("title")).toBe(
      "Updated 2m ago (2026-12-01T11:58:00.000Z)",
    );

    // 3. Cached / stale fallback
    usageState.accounts = [vendorAccount("claude", { observed_at: nowSec - 300, stale: true })];
    view.rerender(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(popover.querySelector("details, summary, [aria-expanded]")).toBeNull();
    expect(screen.getAllByText("Last known")[0]!.getAttribute("title")).toBe(
      "Last known · updated 5m ago (2026-12-01T11:55:00.000Z)",
    );
    expect(screen.getByText("7-day limit").closest(".lens-composer-usage-account")?.getAttribute("title")).toBe(
      "Last known · updated 5m ago (2026-12-01T11:55:00.000Z)",
    );

    // 4. Multi-account mixed freshness
    usageState.accounts = [
      vendorAccount("claude", { slot: 1, observed_at: nowSec - 120, stale: false }),
      vendorAccount("claude", { slot: 2, observed_at: nowSec - 300, stale: true }),
    ];
    view.rerender(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(screen.getByText("Remaining").getAttribute("title")).toBe(
      "Account 1: Updated 2m ago (2026-12-01T11:58:00.000Z) · Account 2: Last known · updated 5m ago (2026-12-01T11:55:00.000Z)",
    );
    expect(screen.getByText("Account 1").closest(".lens-composer-usage-account")?.getAttribute("title")).toBe(
      "Updated 2m ago (2026-12-01T11:58:00.000Z)",
    );
    expect(screen.getByText("Account 2").closest(".lens-composer-usage-account")?.getAttribute("title")).toBe(
      "Last known · updated 5m ago (2026-12-01T11:55:00.000Z)",
    );

    // 5. Unavailable state without fallback
    usageState.accounts = [];
    view.rerender(
      <ChatContractProvider
        contract={contract({
          context: { state: "Unavailable" },
          usage: { state: "Unavailable", note: "Quota endpoint unreachable", windows: [] },
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(popover.querySelector("details, summary, [aria-expanded]")).toBeNull();
    expect(screen.getAllByText("Unavailable")[0]!.getAttribute("title")).toBe(
      "Unavailable · Quota endpoint unreachable",
    );
  });

  it("ticks fallback observation age while open without a reset timer or new quota publication", async () => {
    vi.useFakeTimers();
    const nowMs = new Date("2026-12-01T12:00:00.000Z").getTime();
    vi.setSystemTime(nowMs);
    const nowSec = Math.floor(nowMs / 1000);

    usageState.accounts = [
      vendorAccount("claude", {
        observed_at: nowSec,
        stale: false,
        windows: [
          {
            key: "seven_day",
            label: "7-day limit",
            weekly: true,
            percent_left: 55,
            remaining_amount: null,
            resets_at: null,
          },
        ],
      }),
    ];

    render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );

    await openLimits("Context remaining · Not reported");
    const status = screen.getByText("Remaining");
    expect(status.getAttribute("title")).toBe("Updated just now (2026-12-01T12:00:00.000Z)");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });

    expect(status.getAttribute("title")).toBe("Updated 2m ago (2026-12-01T12:00:00.000Z)");
    expect(document.getElementById(status.getAttribute("aria-describedby")!)?.textContent).toContain(
      "Updated 2m ago (2026-12-01T12:00:00.000Z)",
    );
  });

  it("does not clamp future-dated observed_at to just now and rejects non-positive timestamps", async () => {
    vi.useFakeTimers();
    const nowMs = new Date("2026-12-01T12:00:00.000Z").getTime();
    vi.setSystemTime(nowMs);
    const nowSec = Math.floor(nowMs / 1000);

    usageState.accounts = [
      vendorAccount("claude", {
        observed_at: nowSec + 300,
        stale: false,
        windows: [
          {
            key: "seven_day",
            label: "7-day limit",
            weekly: true,
            percent_left: 80,
            remaining_amount: null,
            resets_at: null,
          },
        ],
      }),
    ];

    const view = render(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );

    await openLimits("Context remaining · Not reported");
    const futureStatus = screen.getByText("Remaining");
    expect(futureStatus.getAttribute("title")).toBe("Observed 2026-12-01T12:05:00.000Z");
    expect(futureStatus.getAttribute("title")).not.toContain("just now");

    usageState.accounts = [
      vendorAccount("claude", {
        observed_at: nowSec + 300,
        stale: true,
        windows: [
          {
            key: "seven_day",
            label: "7-day limit",
            weekly: true,
            percent_left: 80,
            remaining_amount: null,
            resets_at: null,
          },
        ],
      }),
    ];
    view.rerender(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(screen.getAllByText("Last known")[0]!.getAttribute("title")).toBe(
      "Last known · observed 2026-12-01T12:05:00.000Z",
    );

    usageState.accounts = [
      vendorAccount("claude", {
        observed_at: 0,
        stale: false,
        windows: [
          {
            key: "seven_day",
            label: "7-day limit",
            weekly: true,
            percent_left: 80,
            remaining_amount: null,
            resets_at: null,
          },
        ],
      }),
    ];
    view.rerender(
      <ChatContractProvider
        contract={contract({
          context: { state: "Not reported" },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );
    expect(screen.getByText("Remaining").getAttribute("title")).toBe("Signed in");
  });

  it("exposes freshness, scope, provenance, and unavailable evidence to keyboard and screen readers without Details", async () => {
    vi.useFakeTimers();
    const nowMs = new Date("2026-12-01T12:00:00.000Z").getTime();
    vi.setSystemTime(nowMs);
    const nowSec = Math.floor(nowMs / 1000);

    usageState.accounts = [vendorAccount("claude", { observed_at: nowSec - 120, stale: false })];
    const view = render(
      <ChatContractProvider
        contract={contract({
          context: {
            state: "Estimated",
            remainingPercent: 75,
            summary: "50,000 of 200,000 tokens",
            note: "Last reported estimate",
          },
          usage: { state: "Not reported", windows: [] },
          usageVendor: "claude",
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );

    await openLimits("Context remaining · 75% · Estimated");
    const popover = document.querySelector(".lens-composer-telemetry")!;
    expect(popover.querySelector("details, summary, [aria-expanded]")).toBeNull();
    expect(screen.queryByText("Details")).toBeNull();

    const scopeHeader = popover.querySelector(".lens-composer-usage-plan") as HTMLElement;
    const freshnessStatus = screen.getByText("Remaining");
    const accountGroup = screen.getByText("7-day limit").closest(".lens-composer-usage-account") as HTMLElement;
    const contextBar = screen.getByText("Context").closest(".lens-composer-usage-bar") as HTMLElement;

    expect(scopeHeader.tabIndex).toBe(0);
    expect(freshnessStatus.tabIndex).toBe(0);
    expect(accountGroup.tabIndex).toBe(0);
    expect(contextBar.tabIndex).toBe(0);

    expect(document.getElementById(scopeHeader.getAttribute("aria-describedby")!)?.textContent).toContain(
      "Account-wide fallback from Lens signed-in accounts (not per-agent attribution)",
    );
    expect(document.getElementById(freshnessStatus.getAttribute("aria-describedby")!)?.textContent).toContain(
      "Updated 2m ago (2026-12-01T11:58:00.000Z)",
    );
    expect(document.getElementById(accountGroup.getAttribute("aria-describedby")!)?.textContent).toContain(
      "Updated 2m ago (2026-12-01T11:58:00.000Z)",
    );
    expect(document.getElementById(contextBar.getAttribute("aria-describedby")!)?.textContent).toContain(
      "Estimated · 50,000 of 200,000 tokens · Last reported estimate",
    );

    act(() => freshnessStatus.focus());
    expect(document.activeElement).toBe(freshnessStatus);
    const freshnessTooltips = screen.getAllByRole("tooltip", { hidden: true });
    expect(
      freshnessTooltips.some((node) =>
        node.textContent?.includes("Updated 2m ago (2026-12-01T11:58:00.000Z)"),
      ),
    ).toBe(true);

    act(() => scopeHeader.focus());
    expect(document.activeElement).toBe(scopeHeader);
    expect(
      screen
        .getAllByRole("tooltip", { hidden: true })
        .some((node) =>
          node.textContent?.includes(
            "Account-wide fallback from Lens signed-in accounts (not per-agent attribution)",
          ),
        ),
    ).toBe(true);

    // Unavailable state without fallback exposes explanation on keyboard focus & screen-reader description
    usageState.accounts = [];
    view.rerender(
      <ChatContractProvider
        contract={contract({
          context: { state: "Unavailable" },
          usage: { state: "Unavailable", note: "Quota endpoint unreachable", windows: [] },
        })}
      >
        <ComposerInput />
      </ChatContractProvider>,
    );

    const unavailableNote = screen.getByText("No usage limits reported");
    expect(unavailableNote.tabIndex).toBe(0);
    expect(document.getElementById(unavailableNote.getAttribute("aria-describedby")!)?.textContent).toContain(
      "Unavailable · Quota endpoint unreachable",
    );
    act(() => unavailableNote.focus());
    expect(document.activeElement).toBe(unavailableNote);
    expect(
      screen
        .getAllByRole("tooltip", { hidden: true })
        .some((node) => node.textContent?.includes("Unavailable · Quota endpoint unreachable")),
    ).toBe(true);
  });

  it("paints keyboard-focused usage evidence tooltips above the usage popover via Radix Popper z-index", async () => {
    const nowMs = new Date("2026-12-01T12:00:00.000Z").getTime();
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const nowSec = Math.floor(nowMs / 1000);

    const layerOrderCss = readFileSync(join(process.cwd(), "src/app/layer-order.css"), "utf8");
    const tokensCss = readFileSync(join(process.cwd(), "src/ui/design/foundations/tokens.css"), "utf8");
    const primitivesCss = readFileSync(join(process.cwd(), "src/ui/design/primitives/primitives.css"), "utf8");
    const composerCss = readFileSync(join(process.cwd(), "src/ui/features/chat/composer/composer.css"), "utf8");

    const layerMatch = layerOrderCss.match(/^@layer\s+([^;]+);/m);
    const layerOrder = (layerMatch?.[1] ?? "").split(",").map((name) => name.trim()).filter(Boolean);
    expect(layerOrder.indexOf("lens-features")).toBeGreaterThan(layerOrder.indexOf("components"));

    // Extract numeric custom properties from tokens.css and flatten layered z-index
    // rules in layer-order.css precedence order so jsdom evaluates cross-layer
    // cascade and Radix Popper copies the resolved computed zIndex onto its wrapper.
    const cssTokens = new Map<string, number>();
    postcss.parse(tokensCss).walkDecls((decl) => {
      if (!decl.prop.startsWith("--")) return;
      const parsed = Number(decl.value.trim());
      if (Number.isFinite(parsed)) cssTokens.set(decl.prop, parsed);
    });
    const resolveZValue = (raw: string): string => {
      const substituted = raw.replace(
        /var\((--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\)/g,
        (_m, name: string, fallback?: string) => {
          const resolved = cssTokens.get(name);
          return resolved !== undefined ? String(resolved) : (fallback?.trim() ?? "");
        },
      );
      const calcMatch = substituted.match(/^calc\(\s*(\d+)\s*([+-])\s*(\d+)\s*\)$/);
      if (calcMatch) {
        const left = Number(calcMatch[1]);
        const right = Number(calcMatch[3]);
        return String(calcMatch[2] === "+" ? left + right : left - right);
      }
      return substituted;
    };

    const byLayer = new Map<string, string[]>();
    for (const source of [primitivesCss, composerCss]) {
      postcss.parse(source).walkAtRules("layer", (atRule) => {
        const layerName = atRule.params.trim();
        const rules: string[] = [];
        atRule.walkRules((rule) => {
          rule.walkDecls("z-index", (decl) => {
            rules.push(`${rule.selector} { z-index: ${resolveZValue(decl.value)}; }`);
          });
        });
        if (rules.length > 0) {
          byLayer.set(layerName, [...(byLayer.get(layerName) ?? []), ...rules]);
        }
      });
    }

    const styleEl = document.createElement("style");
    styleEl.textContent = layerOrder.flatMap((name) => byLayer.get(name) ?? []).join("\n");
    document.head.appendChild(styleEl);

    try {
      usageState.accounts = [vendorAccount("claude", { observed_at: nowSec - 120, stale: false })];
      render(
        <ChatContractProvider
          contract={contract({
            context: {
              state: "Estimated",
              remainingPercent: 75,
              summary: "50,000 of 200,000 tokens",
              note: "Last reported estimate",
            },
            usage: { state: "Not reported", windows: [] },
            usageVendor: "claude",
          })}
        >
          <ComposerInput />
        </ChatContractProvider>,
      );

      await openLimits("Context remaining · 75% · Estimated");
      const popoverContent = document.querySelector(".lens-composer-usage-popover") as HTMLElement;
      expect(popoverContent).not.toBeNull();
      const popoverWrapper = popoverContent.closest<HTMLElement>("[data-radix-popper-content-wrapper]")!;
      expect(popoverWrapper).not.toBeNull();

      const popoverZ = Number(getComputedStyle(popoverContent).zIndex);
      expect(popoverZ).toBe(cssTokens.get("--lens-z-popover"));
      expect(Number(popoverWrapper.style.zIndex)).toBe(popoverZ);

      const accountGroup = screen.getByText("7-day limit").closest(".lens-composer-usage-account") as HTMLElement;
      const contextBar = screen.getByText("Context").closest(".lens-composer-usage-bar") as HTMLElement;

      for (const [target, expectedText] of [
        [accountGroup, "Updated 2m ago (2026-12-01T11:58:00.000Z)"],
        [contextBar, "Estimated · 50,000 of 200,000 tokens · Last reported estimate"],
      ] as const) {
        act(() => target.focus());
        expect(document.activeElement).toBe(target);

        const tooltipRoleNode = screen
          .getAllByRole("tooltip", { hidden: true })
          .find((node) => node.textContent?.includes(expectedText)) as HTMLElement | undefined;
        expect(tooltipRoleNode).toBeDefined();
        const tooltipContent = tooltipRoleNode!.closest<HTMLElement>(".lens-tooltip-content");
        expect(tooltipContent).not.toBeNull();
        expect(tooltipContent!.classList.contains("lens-composer-usage-tooltip")).toBe(true);

        const tooltipZ = Number(getComputedStyle(tooltipContent!).zIndex);
        expect(tooltipZ).toBeGreaterThan(popoverZ);

        const tooltipWrapper = tooltipContent!.closest<HTMLElement>("[data-radix-popper-content-wrapper]")!;
        expect(tooltipWrapper).not.toBeNull();
        expect(Number(tooltipWrapper.style.zIndex)).toBe(tooltipZ);
        expect(Number(tooltipWrapper.style.zIndex)).toBeGreaterThan(Number(popoverWrapper.style.zIndex));
      }
    } finally {
      styleEl.remove();
    }
  });
});
