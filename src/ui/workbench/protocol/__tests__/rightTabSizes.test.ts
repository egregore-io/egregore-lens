import { expect, it } from "vitest";
import { closeSurface, createDefaultLayout, createIdFactory, focusSurface, openSurface, resizeRegion } from "@/ui/workbench/protocol";
import { deserializeLayout, serializeLayout } from "@/stores/workbench/layout/persistence";

const right = { regionAffinity: "right", placement: "tab" } as const;

function rail() {
  const ids = createIdFactory();
  const files = openSurface(createDefaultLayout(ids), { kind: "files", title: "Files", ...right }, ids);
  const wide = resizeRegion(files.state, "right", 0.5);
  const logs = openSurface(wide, { kind: "logs", title: "Logs", ...right }, ids);
  return { ids, files: files.surfaceId, logs: logs.surfaceId, state: resizeRegion(logs.state, "right", 0.2) };
}

it("brings each tab back with the width it had", () => {
  const { files, logs, state } = rail();
  const atFiles = focusSurface(state, files);
  expect(atFiles.regions.right.size).toBe(0.5);
  expect(focusSurface(atFiles, logs).regions.right.size).toBe(0.2);
  const pulled = focusSurface(focusSurface(resizeRegion(atFiles, "right", 0.6), logs), files);
  expect(pulled.regions.right.size).toBe(0.6);
});

it("leaves the widths of the other tabs alone while a brief is open", () => {
  const { ids, files, logs, state } = rail();
  const brief = openSurface(state, { kind: "logs", title: "Brief", presentation: "inspector", ...right }, ids);
  expect(focusSurface(brief.state, files).regions.right.size).toBe(0.5);
  expect(focusSurface(brief.state, logs).regions.right.size).toBe(0.2);
  expect(brief.state.regions.right.tabSizes).not.toHaveProperty(brief.surfaceId);
});

it("keeps the widths over a restart, without those of closed tabs and without broken ones", () => {
  const { ids, files, logs, state } = rail();
  const saved = JSON.parse(serializeLayout(focusSurface(state, files)));
  saved.regions.right.tabSizes.broken = "wide";
  const back = deserializeLayout(JSON.stringify(saved))!;
  expect(back.regions.right.tabSizes).not.toHaveProperty("broken");
  expect(focusSurface(back, logs).regions.right.size).toBe(0.2);
  const closed = closeSurface(focusSurface(state, files), logs, ids);
  expect(closed.regions.right.size).toBe(0.5);
});
