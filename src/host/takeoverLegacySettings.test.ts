// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import type { LensStoreTransport } from "@/threads/storage/transport";
import { coreSettingsTables } from "@/settings/core/schema";
import { coreTakeoverTables } from "./coreTakeover";
import {
  CORE_SETTINGS_PROJECTION_FILE,
  sharedSettingsHost,
} from "./sharedSettingsHost";
import { isSecretSettingField } from "./takeoverLegacySettings";

const settingsSchemaSql = [...coreSettingsTables, ...coreTakeoverTables]
  .map((t) => {
    const cols = t.columns.map((c) => `"${c.name}" ${c.type}${"notNull" in c && c.notNull ? " NOT NULL" : ""}`);
    const uniq = (t.unique ?? []).map((u) => `UNIQUE(${u.map((c) => `"${c}"`).join(", ")})`);
    return `CREATE TABLE IF NOT EXISTS "${t.name}" (${[...cols, ...uniq].join(", ")});`;
  })
  .join("\n");

const memoryTransport = () => guardedStore(settingsSchemaSql).client("lens");

const tempDirs: string[] = [];

function makeTempDataHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lens-settings-takeover-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("takeoverLegacySettings and sharedSettingsHost", () => {
  it("takes over settings and profiles read-only, strips all secret fields, and survives restart", async () => {
    const dataHome = makeTempDataHome();
    const statePath = path.join(dataHome, "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        active_profile_id: "work-prof",
        themeMode: "light",
        accent: "#ff6600",
        api_key: "sk-never-store-this",
        auth_token: "tok-never-store-this",
        login_email: "hidden@example.com",
      }),
    );

    const profDir = path.join(dataHome, "profiles", "work-prof");
    mkdirSync(profDir, { recursive: true });
    const profPath = path.join(profDir, "profile.json");
    writeFileSync(
      profPath,
      JSON.stringify({
        id: "work-prof",
        name: "Work Profile",
        description: "Daily coding profile",
        provider: "anthropic",
        agent_settings: {
          temperature: 0.2,
          oauth_secret: "secret-never-store",
          refresh_token: "rt-never-store",
        },
      }),
    );

    const stateMtimeBefore = statSync(statePath).mtimeMs;
    const profMtimeBefore = statSync(profPath).mtimeMs;
    const transport = memoryTransport();

    const host1 = sharedSettingsHost({
      dataHome,
      storage: async () => transport,
    });
    expect(await host1.start()).toBe(true);
    expect(host1.visit()).toBeTruthy();

    const report = host1.lastTakeover()!;
    expect(report.stateFound).toBe(true);
    expect(report.profilesImported).toBe(1);
    expect(report.activeProfileRestored).toBe("work-prof");
    // Secret field names reported; values never present anywhere in store or projection.
    expect(report.skippedSecretFields).toEqual(
      expect.arrayContaining([
        "state.api_key",
        "state.auth_token",
        "state.login_email",
        "profiles.work-prof.agent_settings.oauth_secret",
        "profiles.work-prof.agent_settings.refresh_token",
      ]),
    );

    const snap1 = await host1.service.getSnapshot();
    expect(snap1.global.themeMode).toBe("light");
    expect(snap1.global.accent).toBe("#ff6600");
    expect(snap1.activeProfileId).toBe("work-prof");
    const workProf = snap1.profiles.find((p) => p.id === "work-prof")!;
    expect(workProf.name).toBe("Work Profile");
    expect(workProf.custom.temperature).toBe(0.2);

    const serializedSnap = JSON.stringify(snap1);
    expect(serializedSnap).not.toContain("sk-never-store-this");
    expect(serializedSnap).not.toContain("tok-never-store-this");
    expect(serializedSnap).not.toContain("hidden@example.com");
    expect(serializedSnap).not.toContain("secret-never-store");
    expect(serializedSnap).not.toContain("rt-never-store");

    // Mutate global settings, active profile, and profiles, then verify projection + restart persistence without re-patching.
    await host1.service.patchGlobalSettings({ themeMode: "dark", accent: "#0055ff" });
    await host1.service.renameProfile("work-prof", "Work Profile Renamed");
    await host1.service.createProfile({ name: "Focus Mode" });
    await host1.service.switchActiveProfile("focus-mode");
    host1.stop();

    const host2 = sharedSettingsHost({
      dataHome,
      storage: async () => transport,
    });
    expect(await host2.start()).toBe(true);
    const secondReport = host2.lastTakeover()!;
    expect(secondReport.status).toBe("unchanged");
    expect(secondReport.profilesImported).toBe(0);
    const snap2 = await host2.service.getSnapshot();
    expect(snap2.global.themeMode).toBe("dark");
    expect(snap2.global.accent).toBe("#0055ff");
    expect(snap2.activeProfileId).toBe("focus-mode");
    expect(snap2.profiles.map((p) => p.name)).toContain("Work Profile Renamed");
    expect(snap2.profiles.map((p) => p.name)).toContain("Focus Mode");

    const projectionRaw = readFileSync(path.join(dataHome, CORE_SETTINGS_PROJECTION_FILE), "utf8");
    expect(projectionRaw).toContain("Work Profile Renamed");
    expect(projectionRaw).not.toContain("sk-never-store-this");
    expect(projectionRaw).not.toContain("rt-never-store");

    // Legacy files remained strictly untouched.
    expect(statSync(statePath).mtimeMs).toBe(stateMtimeBefore);
    expect(statSync(profPath).mtimeMs).toBe(profMtimeBefore);
    host2.stop();
  });

  it("falls back cleanly when bridge is unavailable", async () => {
    const dataHome = makeTempDataHome();
    const host = sharedSettingsHost({
      dataHome,
      storage: async () => {
        throw new Error("bridge offline");
      },
    });
    expect(await host.start()).toBe(false);
    expect(host.visit()).toBeNull();
    host.stop();
  });

  it("identifies secret field names accurately", () => {
    expect(isSecretSettingField("api_key")).toBe(true);
    expect(isSecretSettingField("accessToken")).toBe(true);
    expect(isSecretSettingField("apiKey")).toBe(true);
    expect(isSecretSettingField("access_token")).toBe(true);
    expect(isSecretSettingField("login_email")).toBe(true);
    expect(isSecretSettingField("password")).toBe(true);
    expect(isSecretSettingField("themeMode")).toBe(false);
    expect(isSecretSettingField("accent")).toBe(false);
  });

  it("keeps an active legacy profile named Default with its own ID alongside another profile, and leaves every legacy file byte-for-byte unchanged across three starts", async () => {
    const dataHome = makeTempDataHome();
    const statePath = path.join(dataHome, "state.json");
    const defaultUuid = "f1a2b3c4d5e67890";
    const defaultProfDir = path.join(dataHome, "profiles", defaultUuid);
    const qwenProfDir = path.join(dataHome, "profiles", "qwen36-plus-vision");
    mkdirSync(defaultProfDir, { recursive: true });
    mkdirSync(qwenProfDir, { recursive: true });

    const stateBytes = Buffer.from(
      JSON.stringify({ active_profile_id: defaultUuid, themeMode: "dark" }, null, 2),
      "utf8",
    );
    const defaultProfBytes = Buffer.from(
      JSON.stringify(
        {
          id: defaultUuid,
          name: "Default",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
        null,
        2,
      ),
      "utf8",
    );
    const qwenProfBytes = Buffer.from(
      JSON.stringify(
        {
          id: "qwen36-plus-vision",
          name: "Qwen 3.6 Plus Vision",
          provider: "opencode-go",
          model: "qwen3.6-plus",
        },
        null,
        2,
      ),
      "utf8",
    );

    const defaultProfPath = path.join(defaultProfDir, "profile.json");
    const qwenProfPath = path.join(qwenProfDir, "profile.json");
    writeFileSync(statePath, stateBytes);
    writeFileSync(defaultProfPath, defaultProfBytes);
    writeFileSync(qwenProfPath, qwenProfBytes);

    const store = guardedStore(settingsSchemaSql);
    const client = store.client("operator");
    const transport: LensStoreTransport = {
      read: (req) => client.read(req as never) as Promise<any>,
      batch: (req) => client.batch(req as never) as Promise<any>,
      receipt: (id) => client.receipt(id) as Promise<any>,
      changes: (req) => client.changes(req as never) as Promise<any>,
    };

    // Start 1: takeover imports BOTH profiles (Default UUID + Qwen), keeps Default active
    const host1 = sharedSettingsHost({ dataHome, storage: async () => transport });
    expect(await host1.start()).toBe(true);
    const report1 = host1.lastTakeover()!;
    expect(report1.profilesScanned).toBe(2);
    expect(report1.profilesImported).toBe(2);
    expect(report1.unreadable).toEqual([]);
    expect(report1.activeProfileRestored).toBe(defaultUuid);

    const snap1 = await host1.service.getSnapshot();
    expect(snap1.profiles.map((p) => [p.id, p.name]).sort()).toEqual([
      [defaultUuid, "Default"],
      ["qwen36-plus-vision", "Qwen 3.6 Plus Vision"],
    ]);
    expect(snap1.activeProfileId).toBe(defaultUuid);
    host1.stop();

    // Start 2: repeat start skips takeover (unchanged fingerprint); mutate a setting
    const host2 = sharedSettingsHost({ dataHome, storage: async () => transport });
    expect(await host2.start()).toBe(true);
    expect(host2.lastTakeover()!.status).toBe("unchanged");
    await host2.service.patchGlobalSettings({ accent: "#10b981" });
    host2.stop();

    // Start 3: changed setting persists, Default is still active, 2 profiles remain
    const host3 = sharedSettingsHost({ dataHome, storage: async () => transport });
    expect(await host3.start()).toBe(true);
    const snap3 = await host3.service.getSnapshot();
    expect(snap3.profiles).toHaveLength(2);
    expect(snap3.activeProfileId).toBe(defaultUuid);
    expect(snap3.global.accent).toBe("#10b981");
    host3.stop();

    // Every legacy file is byte-for-byte identical before and after all 3 starts.
    expect(readFileSync(statePath).equals(stateBytes)).toBe(true);
    expect(readFileSync(defaultProfPath).equals(defaultProfBytes)).toBe(true);
    expect(readFileSync(qwenProfPath).equals(qwenProfBytes)).toBe(true);
  });
});
