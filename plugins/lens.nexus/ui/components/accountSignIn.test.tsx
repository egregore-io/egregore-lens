// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { NexusManagerView } from "./NexusManagerView";
import { AccountField, useAgentAccounts } from "./agentShared";
import { AccountSignInDialog, AgentProxyField } from "./AccountSignIn";
import type { AccountView, LoginStatusResponse, PluginBackend } from "../nexusManagerApi";
import { createSignInTerminalProvider, shellQuote, signInHostFromUi, withoutSecrets, type SignInHost } from "../accountSignIn";
import type { NexusUi } from "../runtime";

const SECRET_STATE = "STATEsecretABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const SECRET_TOKEN = "sk-ant-oat01-ZZZZtokenZZZZ";

function account(id: string, harness: string, label: string, extra: Partial<AccountView> = {}): AccountView {
  return {
    id,
    harness,
    label,
    profileMode: "isolated",
    expectedHandle: null,
    status: "active",
    configVersion: 1,
    configDrifted: false,
    authRevision: 1,
    attachedIdentities: [],
    usage: { windows: [], stale: false },
    ...extra,
  };
}

type Fake = {
  backend: PluginBackend;
  invoke: ReturnType<typeof vi.fn>;
  calls: (cmd: string) => Record<string, unknown>[];
  finish: (state: LoginStatusResponse["state"], extra?: Partial<LoginStatusResponse>) => void;
};

function fakeBackend(opts: { accounts?: AccountView[]; identityProxy?: Record<string, unknown> } = {}): Fake {
  let accounts = opts.accounts ?? [
    account("acc_work", "claude", "Work Claude", { attachedIdentities: [{ agentId: "a_tri", name: "tracker" }] }),
    account("acc_herm", "hermes", "Hermes box"),
  ];
  let status: LoginStatusResponse | null = null;
  let identityProxy: Record<string, unknown> = opts.identityProxy ?? {
    agentId: "a_tri",
    proxyUrl: null,
    effectiveProxyUrl: "http://acct.proxy:8080",
    inheritedFromAccountId: "acc_work",
  };
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    switch (cmd) {
      case "accounts_list":
        return { providerAvailable: true, accounts: accounts.map((a) => ({ ...a })) };
      case "accounts_login_harnesses":
        // Hermes is not registered on this machine: Nexus omits it.
        return {
          harnesses: [
            { harness: "claude", label: "Claude", modes: ["browser"], defaultMode: "browser" },
            { harness: "codex", label: "Codex", modes: ["browser", "device_code"], defaultMode: "browser" },
            { harness: "antigravity", label: "Antigravity", modes: ["browser"], defaultMode: "browser" },
            { harness: "opencode", label: "OpenCode", modes: ["terminal"], defaultMode: "terminal" },
          ],
        };
      case "accounts_login_start": {
        const harness = String(args.harness);
        const base = { ok: true, loginId: "login_1", accountId: String(args.accountId ?? "acc_new"), harness, expiresAt: "2026-12-18T12:10:00Z" };
        const flow =
          harness === "opencode"
            ? { ...base, mode: "terminal" as const, argv: ["nexus", "accounts", "signin", "acc_new"], commandDisplay: "nexus accounts signin acc_new" }
            : harness === "codex" && args.preferDeviceCode
              ? { ...base, mode: "device_code" as const, url: `https://auth.openai.com/codex/device?state=${SECRET_STATE}`, userCode: "WXYZ-1234" }
              : { ...base, mode: "browser" as const, url: `https://${harness === "codex" ? "auth.openai.com" : harness === "antigravity" ? "accounts.google.com" : "claude.com"}/oauth/authorize?state=${SECRET_STATE}&code_challenge=${SECRET_STATE}` };
        status = { ...flow, state: "pending" };
        return flow;
      }
      case "accounts_login_status":
        return { ...status! };
      case "accounts_login_cancel":
        if (status) status = { ...status, state: "cancelled" };
        return { ok: true };
      case "accounts_set_proxy": {
        accounts = accounts.map((a) => (a.id === args.id ? { ...a, proxyUrl: (args.proxyUrl as string | null) ?? null } : a));
        return accounts.find((a) => a.id === args.id);
      }
      case "identity_get_proxy":
        return { ...identityProxy };
      case "identity_set_proxy":
        identityProxy = {
          ...identityProxy,
          proxyUrl: args.proxyUrl ?? null,
          effectiveProxyUrl: args.proxyUrl ?? "http://acct.proxy:8080",
        };
        return { ...identityProxy };
      case "identity_attach_account":
        return { agentId: args.agentId, byHarness: {}, version: 2 };
      default:
        throw new Error(`unknown ${cmd}`);
    }
  });
  return {
    backend: { invoke } as unknown as PluginBackend,
    invoke,
    calls: (cmd) => invoke.mock.calls.filter((c) => c[0] === cmd).map((c) => (c[1] ?? {}) as Record<string, unknown>),
    finish(state, extra = {}) {
      status = { ...status!, state, ...extra };
      if (state === "succeeded") {
        const added = account(status.accountId, status.harness, "Second Claude", { expectedHandle: "second@example.com" });
        accounts = [...accounts, added];
        status.account = added;
        status.expectedHandle = "second@example.com";
      }
    },
  };
}

function host(fake: Fake): SignInHost & { openUrl: ReturnType<typeof vi.fn>; openTerminal: ReturnType<typeof vi.fn> } {
  return { backend: fake.backend, source: () => "nexus", openUrl: vi.fn(), openTerminal: vi.fn(() => true) } as never;
}

const link = (site: string) => `https://${site}/oauth/authorize?state=${SECRET_STATE}&code_challenge=${SECRET_STATE}`;
/** The person's browser. No test opens a real one. */
const openExternal = vi.fn<(url: string) => Promise<{ ok: boolean }>>();
const focusWindow = vi.fn(async () => true);
const consoleSpies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    consoleSpies.push(vi.spyOn(console, level).mockImplementation(() => {}));
  openExternal.mockReset().mockResolvedValue({ ok: true });
  focusWindow.mockClear();
  vi.stubGlobal("lensElectron", { openExternal, focusWindow });
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
});
afterEach(() => {
  // Nothing token-like ever reaches a console.
  for (const spy of consoleSpies.splice(0)) {
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).not.toContain(SECRET_STATE);
    expect(logged).not.toContain(SECRET_TOKEN);
    spy.mockRestore();
  }
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.documentElement.removeAttribute("data-lens-mobile");
});

function expectNoSecretsRendered() {
  const text = document.body.innerHTML;
  expect(text).not.toContain(SECRET_STATE);
  expect(text).not.toContain(SECRET_TOKEN);
}

async function openAddAccount(fake: Fake, h = host(fake)) {
  render(<NexusManagerView backend={fake.backend} signIn={h} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
  const dialog = await screen.findByTestId("nexus-signin-dialog");
  await within(dialog).findByRole("combobox", { name: "Harness" });
  return { dialog, h };
}

async function tick(ms = 2_000) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function confirmExperimentalNotice(dialog: HTMLElement) {
  fireEvent.click(await within(dialog).findByRole("button", { name: "I understand, continue" }));
}

describe("Several accounts notice", () => {
  it("does not show the notice for a program's first account", async () => {
    const fake = fakeBackend({ accounts: [] });
    const { dialog } = await openAddAccount(fake);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await screen.findByTestId("browser-sign-in");
    expect(screen.queryByTestId("nexus-multi-account-notice")).toBeNull();
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude" }]);
  });

  it("shows the experimental notice before adding a second account, cancels cleanly, and asks again next time", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    const notice = await within(dialog).findByTestId("nexus-multi-account-notice");
    expect(within(dialog).getByText("Several accounts are experimental")).toBeTruthy();
    expect(notice.textContent).toBe(
      "You can manage several accounts for the same program in Lens. This is purely an experimental feature. We take no responsibility if an account is deactivated or banned.",
    );
    expect(fake.calls("accounts_login_start")).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("nexus-signin-dialog")).toBeNull());
    expect(fake.calls("accounts_login_start")).toEqual([]);

    // Reopening asks again instead of remembering acknowledgement.
    cleanup();
    const second = await openAddAccount(fake);
    fireEvent.click(within(second.dialog).getByRole("button", { name: "Sign in" }));
    await within(second.dialog).findByTestId("nexus-multi-account-notice");
    expect(fake.calls("accounts_login_start")).toEqual([]);
    await confirmExperimentalNotice(second.dialog);
    await screen.findByTestId("browser-sign-in");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude" }]);
  });

  it("matches agy and antigravity when checking existing accounts", async () => {
    const fake = fakeBackend({ accounts: [account("acc_agy", "agy", "Primary Antigravity")] });
    const { dialog } = await openAddAccount(fake);
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Harness" }), { target: { value: "antigravity" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    const notice = await within(dialog).findByTestId("nexus-multi-account-notice");
    expect(notice.textContent).toBe(
      "You can manage several accounts for the same program in Lens. This is purely an experimental feature. We take no responsibility if an account is deactivated or banned.",
    );
    expect(fake.calls("accounts_login_start")).toEqual([]);
  });

  it("shows the same general notice for any other program without a hardcoded list", async () => {
    const fake = fakeBackend({ accounts: [account("acc_codex", "codex", "Primary Codex")] });
    const { dialog } = await openAddAccount(fake);
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Harness" }), { target: { value: "codex" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    const notice = await within(dialog).findByTestId("nexus-multi-account-notice");
    expect(notice.textContent).toBe(
      "You can manage several accounts for the same program in Lens. This is purely an experimental feature. We take no responsibility if an account is deactivated or banned.",
    );
    expect(fake.calls("accounts_login_start")).toEqual([]);
  });

  it("guards double submit while the account lookup is pending and ignores a stale harness", async () => {
    const fake = fakeBackend({ accounts: [] });
    const real = fake.invoke.getMockImplementation() as (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    let resolveList!: (val: { providerAvailable: boolean; accounts: AccountView[] }) => void;
    let deferred = true;
    fake.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "accounts_list" && deferred) {
        deferred = false;
        return new Promise((resolve) => {
          resolveList = resolve;
        });
      }
      return real(cmd, args);
    });

    render(<AccountSignInDialog host={host(fake)} target={{}} onClose={() => {}} />);
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    await within(dialog).findByRole("combobox", { name: "Harness" });
    const submit = within(dialog).getByRole("button", { name: "Sign in" });
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(fake.calls("accounts_login_start")).toEqual([]);
    // Switch harness while lookup is still in flight; resolving must NOT start the stale Claude selection.
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Harness" }), { target: { value: "codex" } });
    await act(async () => {
      resolveList({ providerAvailable: true, accounts: [] });
    });
    expect(fake.calls("accounts_login_start")).toEqual([]);
    // Now submitting with Codex starts once cleanly.
    const retryBtn = await within(dialog).findByRole("button", { name: "Sign in" });
    fireEvent.click(retryBtn);
    await screen.findByTestId("browser-sign-in");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "codex" }]);
  });

  it("does not skip the notice when the account lookup fails, releases starting, and retries cleanly", async () => {
    const fake = fakeBackend();
    const real = fake.invoke.getMockImplementation() as (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    let failNext = true;
    fake.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "accounts_list" && failNext) {
        throw new Error("accounts unavailable");
      }
      return real(cmd, args);
    });

    const { dialog } = await openAddAccount(fake);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    expect(await within(dialog).findByText("Could not check existing accounts. Try again.")).toBeTruthy();
    expect(fake.calls("accounts_login_start")).toEqual([]);
    expect(screen.queryByTestId("nexus-multi-account-notice")).toBeNull();

    // Retry once lookup recovers: shows the notice before calling loginStart.
    failNext = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    await within(dialog).findByTestId("nexus-multi-account-notice");
    expect(fake.calls("accounts_login_start")).toEqual([]);
    await confirmExperimentalNotice(dialog);
    await screen.findByTestId("browser-sign-in");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude" }]);
  });
});

describe("Add account", () => {
  it("lists only the harnesses Nexus registered; an unregistered one never renders", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    const select = within(dialog).getByRole("combobox", { name: "Harness" }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Claude", "Codex", "Antigravity", "OpenCode"]);
    expect(within(dialog).queryByText(/hermes/i)).toBeNull();
  });

  it("opens the page only when asked, copies its link, waits, and goes by itself once signed in", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name (optional)" }), { target: { value: "Second" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    const browser = await within(dialog).findByRole("button", { name: "Open in browser" });
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude", label: "Second" }]);
    expect(openExternal).not.toHaveBeenCalled();
    expectNoSecretsRendered();
    fireEvent.click(browser);
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(link("claude.com"));
    expect(await within(dialog).findByText("Finish signing in in your browser.")).toBeTruthy();
    fireEvent.click(browser);
    expect(openExternal).toHaveBeenCalledTimes(2);
    // The address the sign-in began with, also after Nexus was asked again.
    await tick();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy link" }));
    expect(await within(dialog).findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(link("claude.com"));
    expect(within(dialog).getByText("Paste the link into the browser or profile you want.")).toBeTruthy();
    expect(openExternal).toHaveBeenCalledTimes(2);
    expect(fake.calls("accounts_login_cancel")).toEqual([]);
    expectNoSecretsRendered();

    expect(fake.calls("accounts_login_status")).toEqual([{ loginId: "login_1" }]);
    expect(focusWindow).not.toHaveBeenCalled();
    const listsBefore = fake.calls("accounts_list").length;
    fake.finish("succeeded");
    await tick();
    expect(await screen.findByText("Signed in as second@example.com")).toBeTruthy();
    expect(focusWindow).toHaveBeenCalledTimes(1);
    const polls = fake.calls("accounts_login_status").length;
    await tick(10_000);
    expect(screen.queryByTestId("nexus-signin-dialog")).toBeNull();
    expect(fake.calls("accounts_login_status").length).toBe(polls);
    // The account lists refresh through the normal read path.
    await waitFor(() => expect(fake.calls("accounts_list").length).toBeGreaterThan(listsBefore));
    expect(await screen.findByText("Second Claude")).toBeTruthy();
    expect(fake.calls("accounts_login_cancel")).toEqual([]);
    expect(openExternal).toHaveBeenCalledTimes(2);
  });

  it.each(["claude", "codex", "antigravity"])("does the same for every program: %s", async (harness) => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Harness" }), { target: { value: harness } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    if (harness === "claude") await confirmExperimentalNotice(dialog);
    const browser = await within(dialog).findByRole("button", { name: "Open in browser" });
    expect(within(dialog).getByRole("button", { name: "Copy link" })).toBeTruthy();
    expect(openExternal).not.toHaveBeenCalled();
    fireEvent.click(browser);
    expect(openExternal).toHaveBeenCalledOnce();
    expect(document.querySelector("webview, iframe")).toBeNull();
  });

  it("says so when no browser came, and keeps the link to copy", async () => {
    openExternal.mockRejectedValue(new Error("no browser"));
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    fireEvent.click(await within(dialog).findByRole("button", { name: "Open in browser" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Lens could not open your browser. Copy the link and paste it into a browser yourself.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy link" }));
    await within(dialog).findByRole("button", { name: "Copied" });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(link("claude.com"));
    openExternal.mockResolvedValue({ ok: true });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open in browser" }));
    expect(await within(dialog).findByText("Finish signing in in your browser.")).toBeTruthy();
    expect(fake.calls("accounts_login_cancel")).toEqual([]);
  });

  it("device code: shows it to copy, beside the ways to the page", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Harness" }), { target: { value: "codex" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /one-time code/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("WXYZ-1234")).toBeTruthy();
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "codex", preferDeviceCode: true }]);
    expect(openExternal).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy code" }));
    await within(dialog).findByRole("button", { name: "Copied" });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("WXYZ-1234");
    expectNoSecretsRendered();
  });

  it("says what failed when a sign-in does not start, and offers Try again", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    const inside = within(dialog);
    const normal = fake.invoke.getMockImplementation() as (cmd: string, args: Record<string, unknown>) => unknown;
    let answer: () => unknown = () => { throw new Error("Nexus is not running"); };
    fake.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) =>
      cmd === "accounts_login_start" ? answer() : normal(cmd, args));
    const failsWith = async (press: string, words: string) => {
      fireEvent.click(inside.getByRole("button", { name: press }));
      if (press === "Sign in") await confirmExperimentalNotice(dialog);
      await waitFor(() => expect(inside.getByRole("alert").textContent).toBe("The sign-in did not start." + words));
      expect(screen.queryByTestId("browser-sign-in")).toBeNull();
    };
    await failsWith("Sign in", "Nexus is not running");
    const started = { ok: true, loginId: "login_1", accountId: "acc_new", harness: "claude", mode: "browser" };
    answer = () => ({ ...started, url: "http://elsewhere.invalid/?state=" + SECRET_STATE });
    await failsWith("Try again", "Claude gave no sign-in page that Lens can open.");
    answer = () => ({ ...started, harness: "codex", url: link("claude.com") });
    await failsWith("Try again", "Nexus answered for another account or program, so Lens stopped. Nothing was changed.");
    expectNoSecretsRendered();
    answer = () => ({ ...started, url: link("claude.com") });
    fireEvent.click(inside.getByRole("button", { name: "Try again" }));
    await screen.findByTestId("browser-sign-in");
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("says when the link could not be copied", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    const copy = await within(dialog).findByRole("button", { name: "Copy link" });
    for (const clipboard of [{ writeText: async () => { throw new Error(link("claude.com")); } }, undefined]) {
      Object.assign(navigator, { clipboard });
      fireEvent.click(copy);
      expect((await within(dialog).findByRole("alert")).textContent).toBe("Lens could not copy the link. Try again.");
    }
    expectNoSecretsRendered();
  });

  it("rejects the status of another login", async () => {
    const fake = fakeBackend();
    const onSignedIn = vi.fn();
    render(<AccountSignInDialog host={host(fake)} target={{harness:"agy"}} automatic={{kind:"agy", current:() => true}}
      onSignedIn={onSignedIn} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open in browser" }));
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(link("accounts.google.com"));
    fake.finish("succeeded", {loginId:"other"});
    await tick();
    expect(onSignedIn).not.toHaveBeenCalled();
    expect(focusWindow).not.toHaveBeenCalled();
    expect(screen.queryByTestId("browser-sign-in")).toBeNull();
    expect(fake.calls("accounts_login_cancel")).toEqual([{loginId:"login_1"}]);
  });

  it("terminal: opens a terminal tab running argv and shows the command", async () => {
    const fake = fakeBackend();
    const { dialog, h } = await openAddAccount(fake);
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Harness" }), { target: { value: "opencode" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    expect(await within(dialog).findByText("Finish in the terminal tab…")).toBeTruthy();
    expect(h.openTerminal).toHaveBeenCalledWith("login_1", ["nexus", "accounts", "signin", "acc_new"], "Sign in · OpenCode");
    expect(within(dialog).getByText("nexus accounts signin acc_new")).toBeTruthy();
  });

  it("terminal: shows the command to copy, and opens no tab, where Lens cannot start a shell", async () => {
    vi.stubGlobal("lensElectron", { openExternal, focusWindow, localShells: false });
    const fake = fakeBackend();
    const open = vi.fn();
    const ui = { ctx: { backend: fake.backend, terminal: { open } }, store: { getSnapshot: () => ({ status: { gatewayUrl: "http://nexus.invalid", sourceGeneration: "run" }, members: [] }) } };
    const { dialog } = await openAddAccount(fake, signInHostFromUi(ui as unknown as NexusUi) as never);
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Harness" }), { target: { value: "opencode" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    expect(await within(dialog).findByText("Run this in a terminal on this machine, then finish there.")).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("nexus accounts signin acc_new");
    expect(fake.calls("accounts_login_cancel")).toEqual([]);
  });

  it("Cancel calls accounts_login_cancel and polling stops", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    await screen.findByTestId("browser-sign-in");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("browser-sign-in")).toBeNull();
    expect(fake.calls("accounts_login_cancel")).toEqual([{ loginId: "login_1" }]);
    await waitFor(() => expect(screen.queryByTestId("nexus-signin-dialog")).toBeNull());
    await tick(10_000);
    expect(fake.calls("accounts_login_status")).toEqual([]);
  });

  it("cancels a pending login once on unmount without an explicit close", async () => {
    const fake = fakeBackend();
    const view = render(<AccountSignInDialog host={host(fake)} target={{}} onClose={() => {}} />);
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    await within(dialog).findByRole("combobox", { name: "Harness" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    await screen.findByTestId("browser-sign-in");
    view.unmount();
    expect(fake.calls("accounts_login_cancel")).toEqual([{ loginId: "login_1" }]);
    const polls = fake.calls("accounts_login_status").length;
    await tick(10_000);
    expect(fake.calls("accounts_login_status")).toHaveLength(polls);
  });

  it("closes on Escape, but never ends a sign-in under way", async () => {
    const fake = fakeBackend();
    const onClose = vi.fn();
    render(<AccountSignInDialog host={host(fake)} target={{}} onClose={onClose} />);
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    await within(dialog).findByRole("combobox", { name: "Harness" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    await screen.findByTestId("browser-sign-in");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(fake.calls("accounts_login_cancel")).toEqual([]);
  });

  it("keeps a sign-in that is still starting through Escape and a click outside, and lets Cancel end it", async () => {
    const fake = fakeBackend();
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const real = fake.invoke.getMockImplementation() as (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
    fake.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === "accounts_login_start") await held;
      return real(cmd, args);
    });
    const onClose = vi.fn();
    const view = render(<AccountSignInDialog host={host(fake)} target={{}} onClose={onClose} />);
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    await within(dialog).findByRole("combobox", { name: "Harness" });
    const overlay = document.querySelector(".lens-dialog-frame-overlay")!;
    fireEvent.mouseDown(overlay);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    await within(dialog).findByRole("button", { name: "Starting…" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.mouseDown(overlay);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    view.unmount();
    answer();
    await waitFor(() => expect(fake.calls("accounts_login_cancel")).toEqual([{ loginId: "login_1" }]));
  });

  it("leaves a sign-in alone once Lens is connected to another Nexus", async () => {
    const asked = (fake: Fake) => fake.invoke.mock.calls.map(([cmd]) => cmd).filter((cmd) => /login_(status|cancel)/.test(cmd));
    const open = async () => {
      const fake = fakeBackend();
      const moving = { ...host(fake), now: "nexus" as string | null, source() { return this.now; } };
      const onSignedIn = vi.fn();
      const view = render(<AccountSignInDialog host={moving} target={{}} onSignedIn={onSignedIn} onClose={() => {}} />);
      const dialog = await screen.findByTestId("nexus-signin-dialog");
      await within(dialog).findByRole("combobox", { name: "Harness" });
      const signIn = async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
        await confirmExperimentalNotice(dialog);
      };
      return { fake, moving, onSignedIn, view, signIn };
    };
    const stopped = () => screen.findByText(/connected to another Nexus now, or Nexus restarted/);

    // While the page opens.
    let run = await open();
    let opened!: () => void;
    openExternal.mockImplementationOnce(() => new Promise((resolve) => { opened = () => resolve({ ok: true }); }));
    await run.signIn();
    fireEvent.click(await screen.findByRole("button", { name: "Open in browser" }));
    run.moving.now = "other";
    await act(async () => opened());
    await stopped();
    await tick(10_000);
    run.view.unmount();
    expect(asked(run.fake)).toEqual([]);

    // Before Nexus answers the start, and with the dialog already gone.
    run = await open();
    openExternal.mockClear();
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const real = run.fake.invoke.getMockImplementation() as (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
    run.fake.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === "accounts_login_start") await held;
      return real(cmd, args);
    });
    await run.signIn();
    run.view.unmount();
    run.moving.now = "other";
    await act(async () => answer());
    expect(openExternal).not.toHaveBeenCalled();
    expect(asked(run.fake)).toEqual([]);

    // Between polls. A gap in the connection is not another Nexus.
    run = await open();
    await run.signIn();
    await screen.findByTestId("browser-sign-in");
    run.moving.now = null;
    await tick();
    expect(asked(run.fake)).toEqual([]);
    run.moving.now = "nexus";
    await tick();
    expect(asked(run.fake)).toEqual(["accounts_login_status"]);
    run.fake.finish("succeeded");
    run.moving.now = "other";
    await tick();
    await stopped();
    run.view.unmount();
    expect(asked(run.fake)).toEqual(["accounts_login_status"]);
    expect(run.onSignedIn).not.toHaveBeenCalled();

    // Before Cancel.
    run = await open();
    await run.signIn();
    await screen.findByTestId("browser-sign-in");
    run.moving.now = "other";
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    run.view.unmount();
    await tick();
    expect(asked(run.fake)).toEqual([]);
  });

  it("asks nothing until it is known which Nexus Lens is connected to", async () => {
    const fake = fakeBackend();
    const moving = { ...host(fake), now: null as string | null, source() { return this.now; } };
    const dialog = () => <AccountSignInDialog host={moving} target={{ harness: "claude", agentId: "a_tri" }} onClose={() => {}} />;
    const { rerender } = render(dialog());
    await tick(10_000);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(fake.invoke).not.toHaveBeenCalled();
    moving.now = "nexus";
    rerender(dialog());
    await screen.findByText("Work Claude");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByTestId("browser-sign-in");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude", accountId: "acc_work" }]);
    // From then on it belongs to that one.
    moving.now = "other";
    await tick();
    expect(await screen.findByText(/connected to another Nexus now, or Nexus restarted/)).toBeTruthy();
    expect(fake.calls("accounts_login_status")).toEqual([]);
  });

  it("names the Nexus that Lens is connected to and its run", () => {
    const store = { status: null as unknown, replacingPublishedAuthority: false, getSnapshot() { return { status: this.status }; } };
    const { source } = signInHostFromUi({ ctx: { backend: {} }, store } as unknown as NexusUi)!;
    expect(source()).toBeNull();
    const seen = [["http://a", "1"], ["http://a", "2"], ["http://b", "2"]].map(([gatewayUrl, sourceGeneration]) => {
      store.status = { gatewayUrl, sourceGeneration };
      return source();
    });
    expect(new Set([...seen, null]).size).toBe(4);
    store.replacingPublishedAuthority = true;
    expect(source()).toBeNull();
  });

  it("Cancel after a poll stops polling and cancels the pending login", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    await screen.findByTestId("browser-sign-in");
    await tick();
    expect(fake.calls("accounts_login_status").length).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(fake.calls("accounts_login_cancel")).toEqual([{ loginId: "login_1" }]);
    await tick(10_000);
    expect(fake.calls("accounts_login_status").length).toBe(1);
  });

  it("failed, expired and cancelled show plain messages, no tokens, and Try again", async () => {
    for (const [state, message] of [
      ["failed", "The sign-in didn't finish."],
      ["expired", "The sign-in timed out before it finished."],
      ["cancelled", "The sign-in was cancelled."],
    ] as const) {
      const fake = fakeBackend();
      const { dialog } = await openAddAccount(fake);
      fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
      await confirmExperimentalNotice(dialog);
      await screen.findByTestId("browser-sign-in");
      fake.finish(state, { error: `token rejected: Bearer ${SECRET_TOKEN} ${SECRET_STATE}` });
      await tick();
      // Lens comes back for one that ended, not for one that was left to run out.
      expect(focusWindow).toHaveBeenCalledTimes(state === "failed" ? 1 : 0);
      focusWindow.mockClear();
      const result = within(await screen.findByTestId("nexus-signin-dialog"));
      expect(await result.findByText(message)).toBeTruthy();
      expectNoSecretsRendered();
      fireEvent.click(result.getByRole("button", { name: "Try again" }));
      expect(result.getByRole("button", { name: "Sign in" })).toBeTruthy();
      cleanup();
    }
  });

  it("on the phone explains desktop-only and calls nothing", async () => {
    document.documentElement.setAttribute("data-lens-mobile", "");
    const fake = fakeBackend();
    render(<AccountSignInDialog host={host(fake)} onClose={() => {}} />);
    expect(screen.getByTestId("nexus-signin-desktop-only").textContent).toContain("Sign in from your desktop Lens");
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});

describe("Sign in again", () => {
  it("passes the account id and no label", async () => {
    const fake = fakeBackend();
    render(<NexusManagerView backend={fake.backend} signIn={host(fake)} />);
    fireEvent.click(await screen.findByRole("button", { name: /Work Claude/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Sign in" }).hasAttribute("disabled")).toBe(false));
    expect(within(dialog).queryByRole("combobox", { name: "Harness" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await screen.findByTestId("browser-sign-in");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude", accountId: "acc_work" }]);
  });

  it("from an agent card resolves the agent's account", async () => {
    const fake = fakeBackend();
    render(<AccountSignInDialog host={host(fake)} target={{ harness: "claude", agentId: "a_tri" }} onClose={() => {}} />);
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    expect(await within(dialog).findByText("Work Claude")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await screen.findByTestId("browser-sign-in");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude", accountId: "acc_work" }]);
  });
});

describe("Sign in again from an agent card", () => {
  it("keeps Sign in off until the agent's account is known, so a fast click can't add a new one", async () => {
    const fake = fakeBackend();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const real = fake.invoke.getMockImplementation() as (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    fake.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "accounts_list") await gate;
      return real(cmd, args);
    });
    render(<AccountSignInDialog host={host(fake)} target={{ harness: "claude", agentId: "a_tri" }} onClose={() => {}} />);
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    await within(dialog).findByRole("combobox", { name: "Harness" });
    const button = within(dialog).getByRole("button", { name: "Sign in" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    fireEvent.submit(dialog.querySelector("form")!);
    expect(fake.calls("accounts_login_start")).toEqual([]);
    release();
    expect(await within(dialog).findByText("Work Claude")).toBeTruthy();
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "Sign in" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await screen.findByTestId("browser-sign-in");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude", accountId: "acc_work" }]);
  });
});

function AgentAccount({ ui }: { ui: NexusUi }) {
  const accounts = useAgentAccounts(ui, "a_tri", "claude");
  const [, rerender] = useState(0);
  return (
    <div onClick={() => rerender((n) => n + 1)}>
      <AccountField ui={ui} agentId="a_tri" accounts={accounts} />
      <AgentProxyField backend={ui.ctx.backend} agentId="a_tri" />
    </div>
  );
}

const status = { gatewayUrl: "http://nexus.invalid", sourceGeneration: "run" };
function fakeUi(fake: Fake) {
  return {
    ctx: { backend: fake.backend, nav: { openSurface: vi.fn() }, fail: vi.fn(), terminal: { open: vi.fn(), registerProvider: vi.fn() } },
    store: { getSnapshot: () => ({ status, members: [] }) },
  } as unknown as NexusUi;
}

describe("Agent Account dropdown", () => {
  it("keeps Add account visible with a reason when sign-in is unavailable", async () => {
    const fake = fakeBackend();
    render(<NexusManagerView backend={fake.backend} />);
    const add = await screen.findByRole("button", { name: "Add account" });
    expect((add as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Sign-in is unavailable here/)).toBeTruthy();
    expect((await screen.findByRole("button", { name: /Work Claude/ })).textContent).toContain("tracker");
  });

  it("opens the requested account and waits for consent before starting sign-in", async () => {
    const fake = fakeBackend();
    render(<NexusManagerView backend={fake.backend} signIn={host(fake)}
      reSignInRequest={{ key: "request", accountId: "acc_work", harness: "claude" }} />);
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    expect(dialog.textContent).toContain("Work Claude");
    expect(fake.calls("accounts_login_start")).toEqual([]);
    fireEvent.click(await within(dialog).findByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude", accountId: "acc_work" }]));
  });

  it("does not substitute another harness or add an account on a stale request", async () => {
    const fake = fakeBackend();
    render(<NexusManagerView backend={fake.backend} signIn={host(fake)}
      reSignInRequest={{ key: "request", accountId: "acc_work", harness: "agy" }} />);
    expect(await screen.findByText("Unable to open sign-in for this account.")).toBeTruthy();
    expect(screen.queryByTestId("nexus-signin-dialog")).toBeNull();
  });

  it("opens each palette request once, including a second request on the same surface", async () => {
    const fake = fakeBackend();
    const handled = vi.fn();
    const page = (id: string) => <NexusManagerView backend={fake.backend} signIn={host(fake)}
      addAccountRequest={id} onAccountRequestHandled={handled} />;
    const view = render(page("first"));
    expect(await screen.findByTestId("nexus-signin-dialog")).toBeTruthy();
    view.rerender(page("first"));
    expect(handled).toHaveBeenCalledTimes(1);
    view.rerender(page("second"));
    expect(handled).toHaveBeenCalledTimes(2);
  });

  it("preselects the origin, excludes remote and mismatched agents and retries only failed switches", async () => {
    const fake = fakeBackend();
    const real = fake.invoke.getMockImplementation() as (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    let reject = true;
    fake.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "identity_attach_account" && args?.agentId === "a_drafter" && reject) {
        reject = false;
        throw new Error("offline");
      }
      return real(cmd, args);
    });
    const ui = Object.assign(fakeUi(fake), { store: { getSnapshot: () => ({ status, members: [
      { agentId: "a_tri", name: "tracker", agent: "claude" },
      { agentId: "a_drafter", name: "Drafter", agent: "claude" },
      { agentId: "a_remote", name: "Remote", agent: "claude", remote: true },
      { agentId: "a_other", name: "Other", agent: "codex" },
    ] }) } });
    render(<AgentAccount ui={ui} />);
    fireEvent.change(await screen.findByRole("combobox", { name: "Switch account" }), { target: { value: "__nexus_sign_in__" } });
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    await within(dialog).findByRole("combobox", { name: "Harness" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    await screen.findByTestId("browser-sign-in");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude" }]);
    fake.finish("succeeded");
    await tick();
    const result = within(await screen.findByTestId("nexus-signin-dialog"));
    expect(result.getAllByRole("checkbox")).toHaveLength(2);
    expect((result.getByLabelText("tracker") as HTMLInputElement).checked).toBe(true);
    expect((result.getByLabelText("Drafter") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(result.getByLabelText("Drafter"));
    expect(fake.calls("identity_attach_account")).toEqual([]);
    fireEvent.click(result.getByText("Use account"));
    await result.findByText(/Couldn't switch Drafter/);
    fireEvent.click(result.getByText("Use account"));
    await waitFor(() => expect(screen.queryByTestId("nexus-signin-dialog")).toBeNull());
    expect(fake.calls("identity_attach_account")).toEqual(["a_drafter", "a_tri", "a_drafter"].map(agentId =>
      ({ agentId, accountId: "acc_new", replace: true })));
  });

  it("offers Add account, and the new account once signed in", async () => {
    const fake = fakeBackend();
    render(<AgentAccount ui={fakeUi(fake)} />);
    const select = (await screen.findByRole("combobox", { name: "Switch account" })) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Work Claude · Current", "Add account…"]);
    fireEvent.change(select, { target: { value: "__nexus_sign_in__" } });
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    // Fixed to the agent's harness.
    const harness = (await within(dialog).findByRole("combobox", { name: "Harness" })) as HTMLSelectElement;
    expect([...harness.options].map((o) => o.textContent)).toEqual(["Claude"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    await screen.findByTestId("browser-sign-in");
    expect(fake.calls("identity_attach_account")).toEqual([]);
    fake.finish("succeeded");
    await tick();
    await screen.findByText("Signed in as second@example.com");
    await waitFor(() =>
      expect([...select.options].map((o) => o.textContent)).toEqual([
        "Work Claude · Current",
        "Second Claude",
        "Add account…",
      ]),
    );
    fireEvent.change(select, { target: { value: "acc_new" } });
    await waitFor(() =>
      expect(fake.calls("identity_attach_account")).toEqual([{ agentId: "a_tri", accountId: "acc_new", replace: true }]),
    );
  });

  it("agent proxy override shows the effective route, saves and clears", async () => {
    const fake = fakeBackend();
    render(<AgentProxyField backend={fake.backend} agentId="a_tri" />);
    const field = await screen.findByTestId("nexus-agent-proxy");
    expect(within(field).getByText("Uses the account's route: http://acct.proxy:8080")).toBeTruthy();
    const input = within(field).getByRole("textbox", { name: /Proxy \(optional\)/ }) as HTMLInputElement;
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "not a url" } });
    fireEvent.submit(field);
    expect(within(field).getByText("Enter a proxy URL such as http://host:8080")).toBeTruthy();
    expect(fake.calls("identity_set_proxy")).toEqual([]);
    fireEvent.change(input, { target: { value: "socks5://agent.proxy:1080" } });
    fireEvent.submit(field);
    await waitFor(() => expect(fake.calls("identity_set_proxy")).toEqual([{ agentId: "a_tri", proxyUrl: "socks5://agent.proxy:1080" }]));
    expect(await within(field).findByText("This agent's own route.")).toBeTruthy();
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.submit(field);
    await waitFor(() => expect(fake.calls("identity_set_proxy")[1]).toEqual({ agentId: "a_tri", proxyUrl: null }));
    expect(await within(field).findByText("Uses the account's route: http://acct.proxy:8080")).toBeTruthy();
  });

  it("masks a proxy password", async () => {
    const fake = fakeBackend({
      identityProxy: { agentId: "a_tri", proxyUrl: "http://me:hunter2pass@agent.proxy:3128", effectiveProxyUrl: "http://me:hunter2pass@agent.proxy:3128" },
    });
    render(<AgentProxyField backend={fake.backend} agentId="a_tri" />);
    const input = (await screen.findByRole("textbox", { name: /Proxy/ })) as HTMLInputElement;
    expect(input.value).not.toContain("hunter2pass");
    expect(document.body.textContent).not.toContain("hunter2pass");
  });
});

describe("Account proxy", () => {
  it("saves and clears the proxy from the account's edit", async () => {
    const fake = fakeBackend();
    render(<NexusManagerView backend={fake.backend} signIn={host(fake)} />);
    fireEvent.click(await screen.findByRole("button", { name: /Work Claude/ }));
    const input = (await screen.findByRole("textbox", { name: /Proxy \(optional\)/ })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "http://acct.proxy:8080" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.calls("accounts_set_proxy")).toEqual([{ id: "acc_work", proxyUrl: "http://acct.proxy:8080" }]));
    await waitFor(() => expect(input.value).toBe("http://acct.proxy:8080"));
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.calls("accounts_set_proxy")[1]).toEqual({ id: "acc_work", proxyUrl: null }));
    expect(fake.calls("accounts_rename")).toEqual([]);
  });

  it("the Add account form passes the proxy to the login", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Proxy \(optional\)/ }), { target: { value: "http://p.example:8080" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await confirmExperimentalNotice(dialog);
    await screen.findByTestId("browser-sign-in");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude", proxyUrl: "http://p.example:8080" }]);
  });
});

describe("helpers", () => {
  it("hides token-like text and URL queries", () => {
    const out = withoutSecrets(`Bearer ${SECRET_TOKEN} at https://x.example/cb?code=${SECRET_STATE} eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig`);
    expect(out).not.toContain(SECRET_TOKEN);
    expect(out).not.toContain(SECRET_STATE);
    expect(out).not.toContain("eyJhbGci");
    expect(out).toContain("https://x.example/cb");
  });

  it("the terminal provider types only Nexus's sign-in command, once", async () => {
    const write = vi.fn();
    const start = vi.fn(async () => {});
    const local = { connect: vi.fn(async () => ({ onOutput: () => () => {}, write, resize: vi.fn(), close: vi.fn(), start })) };
    const provider = createSignInTerminalProvider(local);
    const endpoint = {
      providerId: "lens.plugins.nexus.signin",
      endpointId: "nexus-signin:login_x",
      metadata: { argv: ["nexus", "accounts", "signin", "acc 1"] },
    };
    await (await provider.connect(endpoint)).start?.();
    await (await provider.connect(endpoint)).start?.();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(`${shellQuote(["nexus", "accounts", "signin", "acc 1"])}\r`);
    expect(write.mock.calls[0][0]).toBe("nexus accounts signin 'acc 1'\r");
    const evil = { ...endpoint, endpointId: "nexus-signin:login_y", metadata: { argv: ["rm", "-rf", "/"] } };
    await (await provider.connect(evil)).start?.();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("signInHostFromUi returns null when ui.ctx is missing", () => {
    const partialUi = {} as unknown as NexusUi;
    expect(signInHostFromUi(partialUi)).toBeNull();
  });
});
