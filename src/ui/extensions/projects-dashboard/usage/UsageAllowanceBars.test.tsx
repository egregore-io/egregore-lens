// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { UsageWindow } from "@/ports/usage/UsagePort";
import { allowanceBarWindows, allowanceChipLabel, UsageAllowanceBars } from "./UsageAllowanceBars";

const weekly: UsageWindow = { key: "seven_day", label: "Weekly", weekly: true, percent_left: 34, remaining_amount: null, resets_at: 10000 };
const short: UsageWindow = { key: "five_hour", label: "5-hour limit", weekly: false, percent_left: 72, remaining_amount: null, resets_at: 5000 };
afterEach(cleanup);

it("names both selected windows in a short chip without relabelling a daily quota as five hours", () => {
  const chip = (windows: UsageWindow[]) => allowanceBarWindows(windows).selected.map(allowanceChipLabel).join("·");
  expect(chip([short, weekly])).toBe("7d·5h");
  expect(chip([{ ...weekly, key: "agy_week", label: "Claude and GPT Weekly" }, short])).toBe("Wk·5h");
  expect(chip([{ ...weekly, key: "agy_week", label: "Claude and GPT Weekly" }, { ...short, key: "agy_day", label: "Claude and GPT Daily" }])).toBe("Wk·Day");
  expect(chip([weekly])).toBe("7d");
});

it("renders only the overlapping track in a compact row, retaining named windows and resets on hover", () => {
  render(<UsageAllowanceBars windows={[weekly, short]} now={1000} trackOnly />);
  expect(screen.getAllByRole("meter")).toHaveLength(2);
  expect(document.querySelector(".usage-allowance-legend")).toBeNull();
  expect(screen.getByTitle("Weekly · 34% · 2h 30m")).toBeTruthy();
  expect(screen.getByTitle("5-hour limit · 72% · 1h 6m")).toBeTruthy();
});

it("breaks equal or unreported window ties by key instead of caller order", () => {
  const a = { ...weekly, key: "a", label: "Alpha weekly" }, b = { ...weekly, key: "b", label: "Zulu weekly" };
  const { rerender } = render(<UsageAllowanceBars windows={[b, a]} now={1000} />);
  const read = () => screen.getAllByRole("meter").map(m => m.getAttribute("aria-valuenow"));
  expect(read()).toEqual(["34", "34"]);
  const keys = () => Array.from(document.querySelectorAll(".usage-allowance-reading")).map(el => el.textContent);
  const first = keys();
  expect(first[0]).toContain("Alpha weekly");
  rerender(<UsageAllowanceBars windows={[a, b]} now={1000} />);
  expect(keys()).toEqual(first);
});

it("gives the weekly and short window their own overlapping layer, value and reset", () => {
  render(<UsageAllowanceBars windows={[short, weekly]} now={1000} label="Claude" />);
  const meters = screen.getAllByRole("meter");
  expect(meters.map(m => m.getAttribute("aria-valuenow"))).toEqual(["34", "72"]);
  expect(meters[0].parentElement?.getAttribute("data-series")).toBe("0");
  expect(meters[1].parentElement?.getAttribute("data-series")).toBe("1");
  expect(screen.getByText("34%")).toBeTruthy(); expect(screen.getByText("72%")).toBeTruthy();
  expect(screen.getByText("Resets in 2h 30m")).toBeTruthy();
  expect(screen.getByText("Resets in 1h 6m")).toBeTruthy();
});

it("shows exactly one layer for a vendor with just one window and none for no windows", () => {
  const { rerender } = render(<UsageAllowanceBars windows={[short]} now={1000} />);
  expect(screen.getAllByRole("meter")).toHaveLength(1);
  expect(screen.queryByText("Weekly")).toBeNull();
  rerender(<UsageAllowanceBars windows={[]} now={1000} />);
  expect(screen.queryByRole("meter")).toBeNull();
});

it("does not manufacture a current percent for elapsed, count-only or unreported windows", () => {
  render(<UsageAllowanceBars windows={[{...weekly, resets_at: 900}, {...short, percent_left: null, remaining_amount: 9}]} now={1000} />);
  expect(screen.queryByText("34%")).toBeNull();
  expect(screen.getByText("Awaiting update")).toBeTruthy(); expect(screen.getByText("9 left")).toBeTruthy();
  expect(screen.getAllByRole("meter").every(m => m.getAttribute("data-reported") === "false")).toBe(true);
});

it("keeps extra model-scoped limits visible without crowding the two governing bars", () => {
  render(<UsageAllowanceBars windows={[{...weekly, key: "seven_day_fable", label: "7-day Fable", percent_left: 3}, short, weekly]} now={1000} compact />);
  expect(screen.getAllByRole("meter")).toHaveLength(2);
  expect(screen.getByText("7d Fable")).toBeTruthy(); expect(screen.getByText("3%")).toBeTruthy();
  expect(screen.getAllByText(/Resets in/)).toHaveLength(3);
});
