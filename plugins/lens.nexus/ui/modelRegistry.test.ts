import { expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { getRegistry, startRegistry, subscribeRegistry } from "./modelRegistry";

const cache = vi.hoisted(() => ({ read: vi.fn(), reset: vi.fn() }));
vi.mock("@/lib/phoneReplica", () => ({ readReplica: cache.read }));
vi.mock("@/lib/phoneCache", () => ({ subscribePhoneCacheReset: (fn: () => void) => {
  cache.reset.mockImplementation(fn);
  return () => cache.reset.mockReset();
} }));

it("hydrates, coalesces changes during refresh, repairs on gaps, forgets on logout", async () => {
  const snapshot = (name: string) => ({ models: [{ name }] });
  cache.read.mockResolvedValue(snapshot("cached"));
  let finish!: (result: unknown) => void;
  const held = () => new Promise(resolve => { finish = resolve; });
  const invoke = vi.fn().mockImplementationOnce(held).mockResolvedValueOnce(snapshot("updated"))
    .mockResolvedValueOnce(snapshot("resumed")).mockImplementationOnce(held);
  const close = vi.fn();
  const subscribe = vi.fn().mockResolvedValue({ close });
  const ctx = { backend: { invoke }, lanes: { subscribe } } as unknown as PluginContext;
  const dispose = startRegistry(ctx);
  await Promise.resolve();
  const listener = vi.fn();
  const stop = subscribeRegistry(ctx.backend, listener);
  expect(listener).toHaveBeenCalledWith(snapshot("cached"));
  const [lane, changed, options] = subscribe.mock.calls[0]!;
  expect(lane).toBe("lens.nexus/models");
  changed(); changed();
  finish(snapshot("superseded"));
  expect(await getRegistry(ctx.backend)).toEqual(snapshot("updated"));
  expect(listener).not.toHaveBeenCalledWith(snapshot("superseded"));
  expect(invoke).toHaveBeenCalledTimes(2);
  options.onGap("reset");
  expect(await getRegistry(ctx.backend)).toEqual(snapshot("resumed"));
  changed();
  const late = getRegistry(ctx.backend);
  cache.reset();
  finish(snapshot("old owner"));
  await expect(late).rejects.toThrow("cleared");
  expect(listener).toHaveBeenLastCalledWith({ models: [] });
  stop();
  dispose();
  expect(close).toHaveBeenCalledTimes(1);
});
