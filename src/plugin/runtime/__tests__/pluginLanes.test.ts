import { describe, expect, it, vi } from "vitest";

vi.mock("@/runtime/lanes/laneChannel", () => ({ subscribeLane: vi.fn() }));

import { createPluginLanes } from "../pluginLanes";

describe("ctx.lanes", () => {
  it("is absent when the plugin declares no lanes and uses none", () => {
    expect(createPluginLanes({ id: "lens.quiet" })).toBeUndefined();
  });

  it("subscribes to own and listed lanes with the plugin id, and refuses others", async () => {
    const subscribe = vi.fn().mockResolvedValue({ channelId: "c", ack: { ok: true }, close() {} });
    const lanes = createPluginLanes(
      { id: "lens.viewer", lanes: [{ name: "mine" }], laneUses: [{ lane: "lens.board/items" }] },
      subscribe,
    )!;
    await lanes.subscribe("lens.board/items", () => undefined);
    await lanes.subscribe("lens.viewer/mine", () => undefined);
    expect(subscribe).toHaveBeenCalledWith("lens.board/items", expect.any(Function), { pluginId: "lens.viewer" });
    await expect(lanes.subscribe("lens.other/x", () => undefined)).rejects.toThrow(/not listed in laneUses/);
    expect(subscribe).toHaveBeenCalledTimes(2);
  });
});
