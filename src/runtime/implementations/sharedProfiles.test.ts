// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { LensProfilesRuntime } from "../LensRuntimeContract";
import {
  LENS_PROFILES_REFRESH_EVENT,
  sharedProfiles,
  type CoreSettingsBridge,
} from "./sharedProfiles";

function makeFormer(): LensProfilesRuntime {
  return {
    list: vi.fn(async () => ({ profiles: [], active: "default" })),
    apply: vi.fn(async () => { throw new Error("legacy only"); }),
    rename: vi.fn(async () => { throw new Error("legacy only"); }),
    delete: vi.fn(async () => { throw new Error("legacy only"); }),
  } as unknown as LensProfilesRuntime;
}

describe("sharedProfiles runtime adapter", () => {
  it("falls back unchanged when bridge is absent", () => {
    const former = makeFormer();
    expect(sharedProfiles(former, undefined)).toBe(former);
  });

  it("reads/writes profiles over coreSettings bridge and emits push refresh events", async () => {
    const former = makeFormer();
    let profiles = [
      { id: "default", name: "Default", description: "", theme: {}, preferences: {}, custom: {}, createdAtMs: 1, updatedAtMs: 1 },
      { id: "work", name: "Work", description: "", theme: {}, preferences: {}, custom: {}, createdAtMs: 2, updatedAtMs: 2 },
    ];
    let activeProfileId = "default";
    let watchCb: ((ev: unknown) => void) | undefined;

    const bridge: CoreSettingsBridge = {
      operations: ["listProfiles", "switchActiveProfile", "renameProfile", "deleteProfile"],
      call: vi.fn(async (op: string, args: unknown[]) => {
        if (op === "listProfiles") return { ok: true as const, value: { profiles, activeProfileId } };
        if (op === "switchActiveProfile") {
          activeProfileId = String(args[0]);
          watchCb?.({ kind: "profile.switched" });
          return { ok: true as const, value: { activeProfileId } };
        }
        if (op === "renameProfile") {
          profiles = profiles.map((p) => (p.id === args[0] ? { ...p, name: String(args[1]) } : p));
          watchCb?.({ kind: "profile.renamed" });
          return { ok: true as const, value: profiles.find((p) => p.id === args[0]) };
        }
        return { ok: false as const, kind: "unsupported", message: "no" };
      }),
      watch: vi.fn((_scope, cb) => {
        watchCb = cb;
        return () => {};
      }),
    };

    const refreshes: number[] = [];
    const onRefresh = () => refreshes.push(1);
    window.addEventListener(LENS_PROFILES_REFRESH_EVENT, onRefresh);

    const rt = sharedProfiles(former, bridge);
    await rt.rename("work", "Work Renamed");
    await rt.apply("work");
    const listed = await rt.list();

    window.removeEventListener(LENS_PROFILES_REFRESH_EVENT, onRefresh);

    expect(bridge.call).toHaveBeenCalledWith("switchActiveProfile", ["work"]);
    expect(listed.profiles.find((p) => p.id === "work")?.name).toBe("Work Renamed");
    expect(refreshes.length).toBe(2);
  });
});
