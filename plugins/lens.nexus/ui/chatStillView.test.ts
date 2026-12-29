import { expect, it } from "vitest";
import { chatStillView } from "./chatStillView";

const viewer = (name: string | null, gateway = "http://harbour") => JSON.stringify([gateway, true, name, "pier"]);
const view = {
  viewer: viewer("keeper"), gateway: "http://harbour", mode: "session", lane: "lane-1", viewAs: undefined, clearVersion: 3, withheld: false,
};

it("tells apart everything that changes what somebody may see", () => {
  const all = [view, { ...view, viewer: viewer("visitor") }, { ...view, gateway: "http://island" }, { ...view, lane: "lane-2" },
    { ...view, mode: "dm" }, { ...view, viewAs: "milo" }, { ...view, clearVersion: 4 }].map(chatStillView);
  expect(all).not.toContain(null);
  expect(new Set(all).size).toBe(all.length);
  expect(chatStillView({ ...view })).toBe(all[0]);
});

it("is null as long as one of them is not proven", () => {
  for (const missing of [{ viewer: undefined }, { viewer: null }, { viewer: viewer(null) }, { gateway: "" }, { lane: null }, { withheld: true }]) {
    expect(chatStillView({ ...view, ...missing })).toBeNull();
  }
});
