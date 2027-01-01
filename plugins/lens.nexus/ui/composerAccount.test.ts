// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { composerAccountSource } from "./composerAccount";
import { ACCOUNTS_CHANGED, type PluginBackend } from "./nexusManagerApi";

const UNREPORTED = { label: "Running account not reported", unreported: true };
const account = {
  label: "work", expectedHandle: "hello@example.org", status: "active", harness: "agy",
  attachedIdentities: [{ agentId: "a_one" }],
};
const personal = { ...account, label: "personal", expectedHandle: "personal@example.org", attachedIdentities: [] };
const inventory = (...accounts: unknown[]) => ({ providerAvailable: true, accounts });
const changed = () => window.dispatchEvent(new Event(ACCOUNTS_CHANGED));

let close = () => {};
afterEach(() => close());
function watch(invoke: ReturnType<typeof vi.fn>, session: object = {}) {
  const publish = vi.fn();
  const subscribe = composerAccountSource({ invoke } as unknown as PluginBackend, { agentId: "a_one", harness: "agy", ...session });
  expect(invoke).not.toHaveBeenCalled();
  close = subscribe(publish);
  return publish;
}
/** What is shown once the account list has been read. */
const settled = async (publish: ReturnType<typeof vi.fn>) => {
  await vi.waitFor(() => expect(publish.mock.calls.length).toBeGreaterThan(1));
  return publish.mock.lastCall?.[0];
};

it.each([
  ["HELLO@example.org", { label: "Running as work · hello@example.org" }],
  ["personal@example.org", { label: "Running as personal · personal@example.org", warning: "Set to work, running as personal" }],
  ["other@example.org", { label: "Running as other@example.org", warning: "Set to work, running as other@example.org" }],
])("names the login the runtime reports, %s, and warns when it is not the configured one", async (accountLoginHandle, shown) => {
  expect(await settled(watch(vi.fn().mockResolvedValue(inventory(account, personal)), { accountLoginHandle }))).toEqual(shown);
});

it.each([null, undefined, "  "])("says the login is not reported (%j), and never offers the configured account as the running one", async (accountLoginHandle) => {
  const publish = watch(vi.fn().mockResolvedValue(inventory(account, personal)), { accountLoginHandle });
  expect(await settled(publish)).toEqual({ ...UNREPORTED, note: "Set to work · hello@example.org" });
  for (const [shown] of publish.mock.calls) expect(shown.label).toBe("Running account not reported");
});

it("does not guess when the agent has no account and the harness has only one", async () => {
  expect(await settled(watch(vi.fn().mockResolvedValue(inventory(personal))))).toEqual(UNREPORTED);
});

it("keeps both facts apart when the configured account has no known login", async () => {
  const unknown = { ...account, expectedHandle: null };
  expect(await settled(watch(vi.fn().mockResolvedValue(inventory(unknown)), { accountLoginHandle: "x@example.org" })))
    .toEqual({ label: "Running as x@example.org", note: "Set to work" });
});

it("shows the bare login when two accounts share it, or when accounts cannot be read", async () => {
  const invoke = vi.fn().mockResolvedValueOnce(inventory({ ...account, attachedIdentities: [] }, { ...account, label: "alias", attachedIdentities: [] }))
    .mockRejectedValueOnce(new Error("offline"));
  const publish = watch(invoke, { accountLoginHandle: "hello@example.org" });
  await settled(publish);
  changed();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  await Promise.resolve();
  expect(publish.mock.calls.every(([shown]) => shown.label === "Running as hello@example.org" && !shown.warning)).toBe(true);
});

it("uses only this harness's current assignment, and drops it at once on a change", async () => {
  const invoke = vi.fn().mockResolvedValueOnce(inventory(
    { ...account, harness: "codex" }, { ...account, status: "archived" }, { ...account, attachedIdentities: [{ agentId: "a_two" }] }, account,
  )).mockResolvedValueOnce(inventory({ ...account, label: "antigravity (hello@example.org)" })).mockResolvedValueOnce(inventory(account, account));
  const publish = watch(invoke, { harness: "antigravity" });
  expect((await settled(publish)).note).toBe("Set to work · hello@example.org");
  changed();
  expect(publish).toHaveBeenLastCalledWith(UNREPORTED);
  await vi.waitFor(() => expect(publish.mock.lastCall?.[0].note).toBe("Set to antigravity (hello@example.org)"));
  changed();
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(6));
  expect(publish).toHaveBeenLastCalledWith(UNREPORTED);
});

it("never looks up another machine's session in this machine's accounts", async () => {
  const invoke = vi.fn().mockResolvedValue(inventory(account));
  const publish = watch(invoke, { remote: true, accountLoginHandle: "hello@example.org" });
  await Promise.resolve();
  expect(publish.mock.calls).toEqual([[{ label: "Running as hello@example.org" }]]);
  expect(invoke).not.toHaveBeenCalled();
});

it("drops late answers after a change or after closing", async () => {
  const pending: ((value: unknown) => void)[] = [];
  const publish = watch(vi.fn(() => new Promise((resolve) => pending.push(resolve))));
  changed();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  pending[0]!(inventory(account));
  await Promise.resolve();
  close();
  pending[1]!(inventory(account));
  await Promise.resolve();
  expect(publish.mock.calls).toEqual([[UNREPORTED], [UNREPORTED]]);
});
