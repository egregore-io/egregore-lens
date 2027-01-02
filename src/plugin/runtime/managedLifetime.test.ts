import { expect, it } from "vitest";
import type { PluginLifetime, PluginLifecycle } from "@lens/plugin";
import { prepareLifetime } from "./managedLifetime";

function fixture() {
  let current: PluginLifetime;
  const events: string[] = [];
  const lifecycle: PluginLifecycle = {
    start(lifetime) {
      current = lifetime;
      events.push("start");
      lifetime.onDispose(() => { events.push("closed"); });
      lifetime.onDispose(() => { events.push("unsubscribed"); });
    },
    health() { return { ready: true }; },
    stop(reason) { events.push(reason); },
  };
  return { lifecycle, events, pane: () => current };
}

it("keeps each pane's work visible and releases resources exactly once", async () => {
  const { lifecycle, events, pane } = fixture();
  let notifications = 0;
  const handle = await prepareLifetime(lifecycle, new AbortController().signal, () => notifications++);
  pane().reportActivity("draft", { busy: false, unsaved: true });
  pane().reportActivity("export", { busy: true, unsaved: false });
  expect(handle.activity()).toEqual({ busy: true, unsaved: true });
  pane().reportActivity("export", null);
  expect(handle.activity()).toEqual({ busy: false, unsaved: true });
  await Promise.all([handle.stop("disabled"), handle.stop("removed")]);
  pane().reportActivity("late", { busy: true, unsaved: true });
  expect(notifications).toBe(3);
  expect(handle.activity()).toEqual({ busy: false, unsaved: false });
  expect(events).toEqual(["start", "disabled", "unsubscribed", "closed"]);
});

it.each(["failure", "timeout", "cancel"])("rolls back preparation on %s", async kind => {
  const { lifecycle, events, pane } = fixture();
  const controller = new AbortController();
  lifecycle.health = () => {
    if (kind === "failure") return { ready: false, reason: "Missing runtime" };
    if (kind === "cancel") controller.abort(new Error("Cancelled"));
    return new Promise<never>(() => {});
  };
  await expect(prepareLifetime(lifecycle, controller.signal, () => {}, 25))
    .rejects.toThrow({ failure: "Missing runtime", timeout: "timed out", cancel: "Cancelled" }[kind]);
  expect(pane().signal.aborted).toBe(true);
  expect(events).toEqual(["start", "rollback", "unsubscribed", "closed"]);
});
