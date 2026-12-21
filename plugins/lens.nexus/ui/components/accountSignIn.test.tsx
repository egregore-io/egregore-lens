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
              ? { ...base, mode: "device_code" as const, url: `https://auth.example.com/codex/device?state=${SECRET_STATE}`, userCode: "WXYZ-1234" }
              : { ...base, mode: "browser" as const, url: `https://login.example.com/oauth/authorize?state=${SECRET_STATE}&code_challenge=${SECRET_STATE}` };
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
  return { backend: fake.backend, openUrl: vi.fn(), openTerminal: vi.fn(() => true) } as never;
}

const consoleSpies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    consoleSpies.push(vi.spyOn(console, level).mockImplementation(() => {}));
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

describe("Add account", () => {
  it("lists only the harnesses Nexus registered; an unregistered one never renders", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    const select = within(dialog).getByRole("combobox", { name: "Harness" }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Claude", "Codex", "Antigravity", "OpenCode"]);
    expect(within(dialog).queryByText(/hermes/i)).toBeNull();
  });

  it("browser: opens the vendor page, waits, polls every 2s and stops once signed in", async () => {
    const fake = fakeBackend();
    const { dialog, h } = await openAddAccount(fake);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name (optional)" }), { target: { value: "Second" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    expect(await within(dialog).findByText("Finish signing in in your browser…")).toBeTruthy();
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude", label: "Second" }]);
    expect(h.openUrl).toHaveBeenCalledWith(expect.stringContaining("https://login.example.com/oauth/authorize"));
    expect(dialog.getAttribute("data-mode")).toBe("browser");
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy link" }));
    expectNoSecretsRendered();

    await tick();
    expect(fake.calls("accounts_login_status")).toEqual([{ loginId: "login_1" }]);
    const listsBefore = fake.calls("accounts_list").length;
    fake.finish("succeeded");
    await tick();
    expect(await within(dialog).findByText("Signed in as second@example.com")).toBeTruthy();
    const polls = fake.calls("accounts_login_status").length;
    await tick(10_000);
    expect(fake.calls("accounts_login_status").length).toBe(polls);
    // The account lists refresh through the normal read path.
    await waitFor(() => expect(fake.calls("accounts_list").length).toBeGreaterThan(listsBefore));
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Second Claude")).toBeTruthy();
    expect(fake.calls("accounts_login_cancel")).toEqual([]);
  });

  it("device code: shows the code large with Copy and Open sign-in page", async () => {
    const fake = fakeBackend();
    const { dialog, h } = await openAddAccount(fake);
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Harness" }), { target: { value: "codex" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /one-time code/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    expect(await within(dialog).findByText("WXYZ-1234")).toBeTruthy();
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "codex", preferDeviceCode: true }]);
    expect(h.openUrl).not.toHaveBeenCalled();
    expect(within(dialog).getByText("auth.example.com/codex/device")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy code" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("WXYZ-1234");
    fireEvent.click(within(dialog).getByRole("button", { name: "Open sign-in page" }));
    expect(h.openUrl).toHaveBeenCalledTimes(1);
    expectNoSecretsRendered();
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

  it("Cancel calls accounts_login_cancel and polling stops", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await within(dialog).findByText("Finish signing in in your browser…");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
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
    await within(dialog).findByText("Finish signing in in your browser…");
    view.unmount();
    expect(fake.calls("accounts_login_cancel")).toEqual([{ loginId: "login_1" }]);
    const polls = fake.calls("accounts_login_status").length;
    await tick(10_000);
    expect(fake.calls("accounts_login_status")).toHaveLength(polls);
  });

  it("closing the dialog stops polling and cancels the pending login", async () => {
    const fake = fakeBackend();
    const { dialog } = await openAddAccount(fake);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await within(dialog).findByText("Finish signing in in your browser…");
    await tick();
    expect(fake.calls("accounts_login_status").length).toBe(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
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
      await within(dialog).findByText("Finish signing in in your browser…");
      fake.finish(state, { error: `token rejected: Bearer ${SECRET_TOKEN} ${SECRET_STATE}` });
      await tick();
      expect(await within(dialog).findByText(message)).toBeTruthy();
      expectNoSecretsRendered();
      fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
      expect(within(dialog).getByRole("button", { name: "Sign in" })).toBeTruthy();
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
    await within(dialog).findByText("Finish signing in in your browser…");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude", accountId: "acc_work" }]);
  });

  it("from an agent card resolves the agent's account", async () => {
    const fake = fakeBackend();
    render(<AccountSignInDialog host={host(fake)} target={{ harness: "claude", agentId: "a_tri" }} onClose={() => {}} />);
    const dialog = await screen.findByTestId("nexus-signin-dialog");
    expect(await within(dialog).findByText("Work Claude")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await within(dialog).findByText("Finish signing in in your browser…");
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
    await within(dialog).findByText("Finish signing in in your browser…");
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

function fakeUi(fake: Fake) {
  return {
    ctx: { backend: fake.backend, nav: { openSurface: vi.fn() }, fail: vi.fn(), terminal: { open: vi.fn(), registerProvider: vi.fn() } },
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
    const ui = Object.assign(fakeUi(fake), { store: { getSnapshot: () => ({ members: [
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
    await within(dialog).findByText("Finish signing in in your browser…");
    expect(fake.calls("accounts_login_start")).toEqual([{ harness: "claude" }]);
    fake.finish("succeeded");
    await tick();
    expect(within(dialog).getAllByRole("checkbox")).toHaveLength(2);
    expect((within(dialog).getByLabelText("tracker") as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText("Drafter") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(dialog).getByLabelText("Drafter"));
    expect(fake.calls("identity_attach_account")).toEqual([]);
    fireEvent.click(within(dialog).getByText("Use account"));
    await within(dialog).findByText(/Couldn't switch Drafter/);
    fireEvent.click(within(dialog).getByText("Use account"));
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
    await within(dialog).findByText("Finish signing in in your browser…");
    expect(fake.calls("identity_attach_account")).toEqual([]);
    fake.finish("succeeded");
    await tick();
    await within(dialog).findByText("Signed in as second@example.com");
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
    await within(dialog).findByText("Finish signing in in your browser…");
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
