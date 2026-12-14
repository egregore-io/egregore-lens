import { expect, it } from "vitest";
import { readAppearance, DEFAULT_APPEARANCE, parseThemeBundle } from "./projectAppearance";

it("keeps the two centers independent across JSON roundtrips and projects", () => {
  const one = { ...DEFAULT_APPEARANCE, nerve: { ...DEFAULT_APPEARANCE.nerve, layout: "library" } };
  expect(readAppearance(JSON.parse(JSON.stringify(one)))).toEqual(one);
  expect(readAppearance(undefined).nerve.layout).toBe("spotlight");
  expect(readAppearance(one).control.layout).toBe("horizon");
});
it("refuses malformed imports instead of applying a partial preview", () => {
  const bundle = { version: 1, name: "Weekly", appearance: DEFAULT_APPEARANCE };
  expect(parseThemeBundle(JSON.stringify(bundle))).toEqual(bundle);
  for (const value of [{ ...bundle, css: "body {}" }, { ...bundle, version: 2 }, { ...bundle, appearance: {} },
    { ...bundle, appearance: { ...DEFAULT_APPEARANCE, control: { ...DEFAULT_APPEARANCE.control, accent: "url(/)" } } }]) {
    expect(() => parseThemeBundle(JSON.stringify(value))).toThrow();
  }
});

it("preserves an ordered set of sized Control Center widgets and rejects invalid arrangements", () => {
  const bundle = (widgets: unknown) => JSON.stringify({ version: 1, name: "Weekly",
    appearance: { ...DEFAULT_APPEARANCE, control: { ...DEFAULT_APPEARANCE.control, widgets } } });
  const widgets = ["needs", "tiles", "folders", "reports", "metrics", "work", "activity"]
    .map(id => ({ id, size: id === "folders" ? "half" : "full" }));
  expect(parseThemeBundle(bundle(widgets)).appearance.control.widgets).toEqual(widgets);
  for (const bad of [[], widgets.slice(1), [...widgets.slice(1), widgets[1]],
    [...widgets.slice(1), { id: "needs", size: "huge" }]]) {
    expect(() => parseThemeBundle(bundle(bad))).toThrow();
  }
});

it("inherits live Lens styles for missing tabs and preserves the two legacy centers", () => {
  const old = {
    control: { layout: "desk", accent: "Green", finish: "Glass" },
    nerve: { layout: "reader", accent: "Blue", finish: "Outline" },
  };
  expect(readAppearance(old)).toEqual({ ...DEFAULT_APPEARANCE, ...old });
  const current = readAppearance({ ...old, jobs: { layout: "cards", accent: "Gold", finish: "Outline" } });
  const bundle = JSON.stringify({ version: 1, name: "Legacy", appearance: old });
  expect(parseThemeBundle(bundle, current).appearance).toEqual(current);
  expect(current.jobs.layout).toBe("cards");
  expect(readAppearance(undefined).jobs).toEqual({ layout: "comfortable", accent: "Default", finish: "Solid" });
  expect(readAppearance(undefined).threads).toEqual({ layout: "conversation", accent: "Default", finish: "Solid" });
});

it("checks each tab’s own presets on import and keeps unrelated stored selections intact", () => {
  const config = {
    ...DEFAULT_APPEARANCE,
    threads: { layout: "focus", accent: "Gold", finish: "Outline" },
    jobs: { layout: "compact", accent: "Blue", finish: "Glass" },
  };
  const bundle = (appearance: unknown) => JSON.stringify({ version: 1, name: "Daily", appearance });
  expect(parseThemeBundle(bundle(config)).appearance).toEqual(config);
  for (const invalid of [
    { jobs: { ...config.jobs, layout: "conversation" } },
    { threads: { ...config.threads, layout: "cards" } },
    { jobs: { ...config.jobs, css: "display:none" } },
    { jobs: { ...config.jobs, widgets: [] } },
    { threads: { ...config.threads, accent: "custom" } },
  ]) expect(() => parseThemeBundle(bundle({ ...config, ...invalid }))).toThrow();
  expect(readAppearance({ ...config, jobs: null })).toEqual({ ...config, jobs: DEFAULT_APPEARANCE.jobs });
});
