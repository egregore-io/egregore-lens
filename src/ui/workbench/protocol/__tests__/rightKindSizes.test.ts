import { expect, it } from "vitest";
import { closeSurface, createDefaultLayout, createIdFactory, focusSurface, openSurface, resizeRegion, type SurfaceOpenInput } from "@/ui/workbench/protocol";
import { deserializeLayout, serializeLayout } from "@/stores/workbench/layout/persistence";

const right = { regionAffinity: "right", placement: "tab" } as const;
const chat = (title: string): SurfaceOpenInput => ({
  kind: "extension", title, presentation: "chat", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation",
  params: { target: title }, dedupeParams: ["target"], ...right,
});
const width = (state: { regions: { right: { size: number } } }) => state.regions.right.size;

function rail() {
  const ids = createIdFactory();
  const start = createDefaultLayout(ids);
  const one = openSurface(start, chat("One"), ids);
  const two = openSurface(resizeRegion(one.state, "right", 0.5), chat("Two"), ids);
  return { ids, normal: width(start), one: one.surfaceId, two: two.surfaceId, state: two.state };
}

it("keeps the width from one chat to another, also for one that is new", () => {
  const { one, two, state } = rail();
  expect(width(state)).toBe(0.5);
  const pulled = resizeRegion(focusSurface(state, one), "right", 0.6);
  expect(width(focusSurface(pulled, two))).toBe(0.6);
});

it("gives another kind its own width, and the default while it was never pulled", () => {
  const { ids, normal, one, state } = rail();
  const logs = openSurface(state, { kind: "logs", title: "Logs", ...right }, ids);
  expect(width(logs.state)).toBe(normal);
  const back = focusSurface(resizeRegion(logs.state, "right", 0.2), one);
  expect(width(back)).toBe(0.5);
  expect(width(focusSurface(back, logs.surfaceId))).toBe(0.2);
});

it("remembers the width of a kind after its last tab was closed", () => {
  const { ids, state } = rail();
  const logs = openSurface(state, { kind: "logs", title: "Logs", ...right }, ids);
  const closed = closeSurface(resizeRegion(logs.state, "right", 0.2), logs.surfaceId, ids);
  expect(width(closed)).toBe(0.5);
  expect(width(openSurface(closed, { kind: "logs", title: "Logs", ...right }, ids).state)).toBe(0.2);
});

it("leaves the widths alone while a brief is open", () => {
  const { ids, one, two, state } = rail();
  const brief = openSurface(state, { kind: "logs", title: "Brief", presentation: "inspector", ...right }, ids);
  expect(width(focusSurface(brief.state, one))).toBe(0.5);
  expect(width(focusSurface(brief.state, two))).toBe(0.5);
  expect(brief.state.regions.right.kindSizes).toEqual({ chat: 0.5 });
});

it("keeps the widths over a restart, without broken ones", () => {
  const { ids, one, state } = rail();
  const logs = openSurface(state, { kind: "logs", title: "Logs", ...right }, ids);
  const saved = JSON.parse(serializeLayout(resizeRegion(logs.state, "right", 0.2)));
  saved.regions.right.kindSizes.broken = "wide";
  const back = deserializeLayout(JSON.stringify(saved))!;
  expect(back.regions.right.kindSizes).not.toHaveProperty("broken");
  expect(width(focusSurface(back, one))).toBe(0.5);
});
