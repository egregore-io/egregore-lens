import { expect, it, vi } from "vitest";
import { createNexusReferenceOwners, NexusLoadedMessages } from "./nexusReferences";
import type { PluginContext } from "./plugin-api";
import { NexusStore } from "./store";

const gateway = "http://gateway-a";
const scope = { gateway };
const channelName = "design";

async function fixture() {
  let status = { connected: true, gatewayUrl: gateway, localOperatorName: "principal" };
  const threads = vi.fn(async () => ({ threads: [{ name: channelName, members: ["sender", "principal"], lastAt: null }] }));
  const history = vi.fn<() => Promise<unknown>>().mockResolvedValue({ entries: [] });
  const invoke = vi.fn(async (verb: string, _args?: unknown) => {
    if (verb === "status") return status;
    if (verb === "threads") return threads();
    if (verb === "members") return { members: [] };
    if (verb === "thread_history") return history();
    throw new Error("unexpected verb " + verb);
  });
  const store = new NexusStore({ backend: { invoke }, fail: vi.fn() } as unknown as PluginContext);
  await store.refresh();
  const { channel } = createNexusReferenceOwners({ store, messages: new NexusLoadedMessages() });
  const entry = channel.index(scope)!.get(channelName)!;
  const peek = () => channel.peek!(channelName, entry, scope, new AbortController().signal);
  const update = (changes: Partial<typeof status>) => {
    status = { ...status, ...changes };
    return store.refresh();
  };
  return { channel, entry, peek, threads, history, invoke, update };
}

it("returns an empty channel only after its captured Gateway successfully reads an empty history", async () => {
  const { peek, invoke } = await fixture();
  expect(await peek()).toEqual({ type: "channel", name: channelName, members: 2, messages: [] });
  expect(invoke).toHaveBeenCalledWith("thread_history", { name: channelName, limit: 2, expectedGatewayUrl: gateway }, { read: true });
});

it("shows the latest two Gateway messages with the channel’s member count", async () => {
  const { peek, history } = await fixture();
  history.mockResolvedValueOnce({ entries: [
    { from: "other", when: 1, body: "older", summary: null },
    { from: "sender", when: 2, body: "first", summary: " " },
    { from: "principal", when: 3, body: "full message", summary: "second" },
  ] });
  expect(await peek()).toEqual({ type: "channel", name: channelName, members: 2, messages: [
    { from: "sender", when: 2, text: "first" },
    { from: "principal", when: 3, text: "second" },
  ] });
});

it("keeps a rejected history read and an unreadable latest message distinct from an empty channel", async () => {
  const { peek, history } = await fixture();
  history.mockRejectedValueOnce(new Error("Gateway unavailable"));
  expect(await peek()).toBeNull();
  history.mockResolvedValueOnce({ entries: [{ from: "sender", when: 1, body: "", summary: null }] });
  expect(await peek()).toBeNull();
});

it("refuses the previous Gateway's retained thread list when refreshing the next Gateway fails", async () => {
  const { channel, threads, history, update } = await fixture();
  threads.mockRejectedValueOnce(new Error("thread list unavailable"));
  const other = { gateway: "http://gateway-b" };
  await update({ gatewayUrl: other.gateway });
  expect(channel.index(other)?.get(channelName)).toBeUndefined();
  expect(history).not.toHaveBeenCalled();
});

it.each(["disconnected", "channel removed", "operator switched", "Gateway switched and back"])(
  "drops a history response after the channel's owner changed (%s)", async change => {
    const { channel, entry, peek, threads, history, update } = await fixture();
    let complete!: (value: unknown) => void;
    history.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const pending = peek();
    expect(history).toHaveBeenCalledTimes(1);
    if (change === "channel removed") {
      threads.mockResolvedValueOnce({ threads: [] });
      await update({});
    } else if (change === "disconnected") {
      await update({ connected: false });
    } else if (change === "operator switched") {
      await update({ localOperatorName: "sender" });
    } else {
      await update({ gatewayUrl: "http://gateway-b" });
      await update({ gatewayUrl: gateway });
    }
    complete({ entries: [{ from: "sender", when: 1, body: "previous visit", summary: null }] });
    expect(await pending).toBeNull();
    expect(channel.index(scope)?.get(channelName)?.id).not.toBe(entry.id);
  },
);
