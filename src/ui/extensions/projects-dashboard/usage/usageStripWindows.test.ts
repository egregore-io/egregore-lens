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
