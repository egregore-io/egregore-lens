import type { CoreProfile } from "@/settings/core/schema";
import type { LensProfilesRuntime } from "../LensRuntimeContract";

export type CoreSettingsBridge = NonNullable<NonNullable<Window["lensElectron"]>["coreSettings"]>;

export const LENS_PROFILES_REFRESH_EVENT = "lens:profiles-refresh";

/**
 * Wraps the legacy Python profiles runtime with Electron's core settings/profiles
 * bridge when active. Falls back unchanged to `former` when the bridge is absent.
 */
export function sharedProfiles(
  former: LensProfilesRuntime,
  bridge: CoreSettingsBridge | undefined =
    typeof window !== "undefined" ? window.lensElectron?.coreSettings : undefined,
): LensProfilesRuntime {
  if (!bridge) return former;

  const call = async <T,>(op: string, ...args: unknown[]): Promise<T> => {
    const res = await bridge.call(op, args);
    if (!res || !res.ok) {
      throw new Error(res?.message || `Core settings operation ${op} failed.`);
    }
    return res.value as T;
  };

  // Push refresh notification when core profiles change in any window.
  if (typeof window !== "undefined" && typeof bridge.watch === "function") {
    bridge.watch(null, () => {
      window.dispatchEvent(new CustomEvent(LENS_PROFILES_REFRESH_EVENT));
    });
  }

  return {
    ...former,

    async list() {
      const [coreRes, legacy] = await Promise.all([
        call<{ profiles: CoreProfile[]; activeProfileId: string }>("listProfiles"),
        former.list().catch(() => ({ profiles: [] })),
      ]);
      const byId = new Map((legacy.profiles ?? []).map((p) => [p.id, p]));
      const profiles = coreRes.profiles.map((core) => {
        const existing = byId.get(core.id);
        return existing
          ? { ...existing, name: core.name }
          : {
              id: core.id,
              name: core.name,
              provider: typeof core.custom.provider === "string" ? core.custom.provider : "default",
              scaffold_profile_id: null,
              scaffolds: [],
              origin: "user" as const,
              created_at: core.createdAtMs,
              updated_at: core.updatedAtMs,
            };
      });
      return {
        ...legacy,
        profiles,
      };
    },

    async apply(id: string) {
      await call("switchActiveProfile", id);
      // Never write back to legacy Python store once core settings are active (rollback safety).
      return { applied: true, profile_id: id } as unknown as Awaited<ReturnType<LensProfilesRuntime["apply"]>>;
    },

    async rename(id: string, name: string) {
      await call("renameProfile", id, name);
      // Never write back to legacy Python store once core settings are active (rollback safety).
      return { id, name } as unknown as Awaited<ReturnType<LensProfilesRuntime["rename"]>>;
    },

    async delete(id: string) {
      await call("deleteProfile", id);
      // Never write back to legacy Python store once core settings are active (rollback safety).
      return { deleted: true, id } as unknown as Awaited<ReturnType<LensProfilesRuntime["delete"]>>;
    },
  };
}
