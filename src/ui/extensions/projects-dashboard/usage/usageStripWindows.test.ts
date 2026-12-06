import { describe, expect, it } from "vitest";
import type { UsageAccount, UsageWindow } from "@/ports/usage/UsagePort";
import { projectUsageStripWindows } from "./usageStripWindows";

const now = 1800000000;
const win = (key: string, label: string, percent_left: number | null, weekly = false, resets_at: number | null = now + 60): UsageWindow =>
  ({ key, label, percent_left, remaining_amount: null, weekly, resets_at });
const account = (provider: UsageAccount["provider"], windows: UsageWindow[], extra: Partial<UsageAccount> = {}): UsageAccount => ({
  provider, slot: 1, windows, auth_state: "ok", enabled: true, connected: true, stale: false,
  account_version: null, observed_at: now - 20, next_check_at: null,
  plan: null, reset_credits: null, history: [], ...extra,
});

describe("v23 usage strip window projection", () => {
  it("selects the proved native Codex duration rather than assuming a key", () => {
    const bars = projectUsageStripWindows(account("codex", [
      win("primary", "5-hour limit", 0), win("secondary", "Weekly limit", 64, true),
    ]), now, false);
    expect(bars.map(({ status, percent }) => [status, percent])).toEqual([["current", 64], ["current", 0]]);
    const non5h = projectUsageStripWindows(account("codex", [win("primary", "60-minute limit", 4)]), now, false);
    expect(non5h[1].status).toBe("unreported");
  });

  it("chooses order-independent governing Antigravity pools and excludes non-5h buckets", () => {
    const candidates = [
      win("bucket_1", "Gemini 5-hour", 55), win("bucket_2", "Claude and GPT 5-hour", 23),
      win("bucket_3", "Gemini Weekly", 33, true), win("bucket_4", "Claude and GPT Weekly", 12, true),
      win("bucket_5", "Gemini Daily", 1), win("bucket_6", "Claude and GPT Weekly", 0, true, now - 1),
    ];
    for (const ordered of [candidates, [...candidates].reverse()]) {
      const bars = projectUsageStripWindows(account("agy", ordered), now, false);
      expect(bars.map(({ window, percent }) => [window?.key, percent])).toEqual([["bucket_4", 12], ["bucket_2", 23]]);
    }
  });

  it("pairs the observed Antigravity Gemini buckets without borrowing Claude and GPT weekly quota", () => {
    const geminiWeek = win("bucket_1", "Gemini Weekly", 92.8242, true, now + 7 * 86400);
    const geminiShort = win("bucket_2", "Gemini 5-hour", 73.6282, false, now + 60);
    const claudeWeek = win("bucket_3", "Claude and GPT Weekly", 0, true, now + 4 * 86400);
    const candidates = [geminiWeek, geminiShort, claudeWeek];
    for (const ordered of [candidates, [...candidates].reverse()]) {
      expect(projectUsageStripWindows(account("agy", ordered), now, false))
        .toMatchObject([
          { window: geminiWeek, status: "current", percent: 92.8242 },
          { window: geminiShort, status: "current", percent: 73.6282 },
        ]);
    }
    expect(projectUsageStripWindows(account("agy", candidates), now + 60, false))
      .toMatchObject([
        { window: geminiWeek, status: "current", percent: 92.8242 },
        { window: geminiShort, status: "awaiting", percent: null, lastKnownPercent: null },
      ]);
  });

  it("recognizes the native Antigravity 5h name and leaves a single reported scope alone", () => {
    const nativeWeek = win("gemini-weekly", "Gemini weekly", 100, true);
    const nativeShort = win("gemini-5h", "Gemini 5h", 0);
    expect(projectUsageStripWindows(account("agy", [nativeWeek, nativeShort]), now, false))
      .toMatchObject([{ window: nativeWeek, percent: 100 }, { window: nativeShort, percent: 0 }]);
    const weekOnly = projectUsageStripWindows(account("agy", [nativeWeek], { stale: true }), now, false);
    expect(weekOnly[0]).toMatchObject({ window: nativeWeek, status: "last-known", lastKnownPercent: 100 });
    expect(weekOnly[1]).toMatchObject({ window: undefined, status: "unreported" });
    const unrelated = projectUsageStripWindows(account("agy", [
      win("bucket_1", "Gemini Weekly", 100, true), win("bucket_2", "Claude and GPT 5-hour", 31),
    ]), now, false);
    expect(unrelated.filter(reading => reading.window)).toHaveLength(1);
  });

  it("retains the observed Claude account-wide 7-day reading without inventing a 5-hour limit", () => {
    const canonical = win("seven_day", "7-day limit", 12, true, now + 3 * 86400);
    const fable = win("seven_day_fable", "7-day Fable 5", 73, true, now + 3 * 86400);
    const weeklyOnly = projectUsageStripWindows(account("claude", [fable, canonical]), now, false);
    expect(weeklyOnly[0]).toMatchObject({ window: canonical, status: "current", percent: 12 });
    expect(weeklyOnly[1]).toMatchObject({ window: undefined, status: "unreported" });
    expect(projectUsageStripWindows(account("claude", [fable]), now, false)[0].window).toBeUndefined();
    expect(projectUsageStripWindows(account("claude", [{ ...canonical, weekly: false }]), now, false)[0].percent).toBe(12);
  });

  it("keeps the observed stale Claude pair including a measured zero without current readings", () => {
    const staleClaude = account("claude", [
      win("five_hour", "5-hour limit", 0), win("seven_day", "7-day limit", 71, true, now + 3 * 86400),
    ], { slot: 2, stale: true });
    expect(projectUsageStripWindows(staleClaude, now, false)).toMatchObject([
      { status: "last-known", percent: null, lastKnownPercent: 71 },
      { status: "last-known", percent: null, lastKnownPercent: 0 },
    ]);
  });

  it("chooses the tighter live duplicate GLM canonical limit, independent of wire order", () => {
    const candidates = [
      win("seven_day", "Weekly", 95, true), win("seven_day", "Weekly", 17, true),
      win("five_hour", "5-hour limit", 99), win("five_hour", "5-hour limit", 4),
    ];
    for (const ordered of [candidates, [...candidates].reverse()]) {
      const bars = projectUsageStripWindows(account("glm", ordered), now, false);
      expect(bars.map(({ percent }) => percent)).toEqual([17, 4]);
    }
  });

  it("never presents an old or failed undated low as current", () => {
    const undated = win("seven_day", "Weekly", 2, true, null);
    const fresh = account("claude", [undated], {observed_at: now - 300});
    expect(projectUsageStripWindows(fresh, now, false)[0]).toMatchObject({status: "current", percent: 2});
    expect(projectUsageStripWindows(fresh, now + 1, false)[0]).toMatchObject({status: "last-known", percent: null, lastKnownPercent: 2});
    expect(projectUsageStripWindows(fresh, now, true)[0]).toMatchObject({status: "last-known", percent: null, lastKnownPercent: 2});
    expect(projectUsageStripWindows({...fresh, observed_at: null}, now, false)[0].status).toBe("unreported");
  });

  it("labels elapsed or count-only data without inventing percent left", () => {
    const bars = projectUsageStripWindows(account("claude", [
      win("seven_day", "Weekly", 0, true, now), win("five_hour", "5-hour limit", null),
    ]), now, false);
    expect(bars.map(({ status, percent }) => [status, percent])).toEqual([["awaiting", null], ["unreported", null]]);
  });
});
