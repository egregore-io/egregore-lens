// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_JOB_ROLES,
  STORAGE_KEY,
  addJobRole,
  addProjectJobRole,
  deleteJobRole,
  deleteProjectJobRole,
  hydrateProjectJobRoles,
  isProjectRetiredJobRoleId,
  isRetiredJobRoleId,
  readJobRoles,
  readProjectJobRoles,
  resetJobRoles,
  resetJobRolesStoreForTest,
  resetProjectJobRoles,
  resolveJobRole,
  resolveProjectJobRole,
  restoreJobRole,
  restoreProjectJobRole,
  subscribeJobRoles,
  updateJobRole,
  updateProjectJobRole,
} from "./jobRolesSettings";
import {
  PROJECT_ROLES_MIGRATED_KEY,
  addRoleSkill,
  flushProjectRolesSavesForTest,
  readProjectRoles,
  registerProjectRolesPersistence,
  resetProjectRolesStoreForTest,
  type ProjectRolesPersistenceDoc,
} from "@/stores/roles/projectRoles";

describe("jobRolesSettings", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetJobRolesStoreForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetJobRolesStoreForTest();
  });

  it("seeds the 9 default roles when storage key is absent or unparseable", () => {
    const seeded = readJobRoles();
    expect(seeded).toHaveLength(9);
    expect(seeded.map((r) => r.id)).toEqual([
      "pm",
      "designer",
      "builder-backend",
      "builder-ui",
      "reviewer",
      "evaluator",
      "integrator",
      "researcher",
      "assistant",
    ]);
    expect(seeded).toEqual(DEFAULT_JOB_ROLES);
    // Stable cached reference for useSyncExternalStore.
    expect(readJobRoles()).toBe(seeded);

    window.localStorage.setItem(STORAGE_KEY, "{not-valid-json");
    expect(readJobRoles()).toEqual(DEFAULT_JOB_ROLES);
  });

  it("review: reusing a one-word label does not silently reassign a retired role", () => {
    deleteJobRole("reviewer");
    expect(resolveJobRole(readJobRoles(), "reviewer")).toBeNull();
    const replacement = addJobRole({ label: "Reviewer" });
    expect(replacement.id).not.toBe("reviewer");
    expect(resolveJobRole(readJobRoles(), replacement.id)?.id).toBe(replacement.id);
    expect(resolveJobRole(readJobRoles(), "reviewer")).toBeNull();
  });

  it("preserves an explicit empty list [] when all roles are deleted and supports legacy array storage", () => {
    for (const role of readJobRoles()) {
      deleteJobRole(role.id);
    }
    expect(readJobRoles()).toEqual([]);
    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "{}");
    expect(stored.roles).toEqual([]);
    expect(stored.retiredIds).toEqual(DEFAULT_JOB_ROLES.map((r) => r.id));

    // Simulate reload by clearing module cache via direct storage check.
    resetJobRolesStoreForTest();
    window.localStorage.setItem(STORAGE_KEY, "[]");
    expect(readJobRoles()).toEqual([]);
  });

  it("adds, renames, updates icon/color, deletes, and resets roles with validation", () => {
    const listener = vi.fn();
    const unsub = subscribeJobRoles(listener);

    const added = addJobRole({ label: "  Release Lead ", icon: "wrench", color: "orange" });
    expect(added).toEqual({
      id: "release-lead",
      label: "Release Lead",
      icon: "wrench",
      color: "orange",
    });
    expect(readJobRoles()).toHaveLength(10);
    expect(listener).toHaveBeenCalledTimes(1);

    // Duplicate & empty validation on add.
    expect(() => addJobRole({ label: "   " })).toThrow(/empty/i);
    expect(() => addJobRole({ label: "release lead" })).toThrow(/already exists/i);

    // Rename & icon/color update.
    const updated = updateJobRole("release-lead", {
      label: "Release Captain",
      icon: "terminal",
      color: "green",
    });
    expect(updated).toEqual({
      id: "release-lead",
      label: "Release Captain",
      icon: "terminal",
      color: "green",
    });

    // Duplicate & empty validation on update.
    expect(() => updateJobRole("release-lead", { label: "  " })).toThrow(/empty/i);
    expect(() => updateJobRole("release-lead", { label: "PM" })).toThrow(/already exists/i);

    // Delete.
    deleteJobRole("release-lead");
    expect(readJobRoles().some((r) => r.id === "release-lead")).toBe(false);

    // Reset restores the 9 defaults.
    resetJobRoles();
    expect(readJobRoles()).toEqual(DEFAULT_JOB_ROLES);
    unsub();
  });

  it("resolves by exact id, case-insensitive label, renamed role, and falls back gracefully for orphaned values", () => {
    expect(resolveJobRole(readJobRoles(), "")).toBeNull();
    expect(resolveJobRole(readJobRoles(), "   ")).toBeNull();
    expect(resolveJobRole(readJobRoles(), null)).toBeNull();

    // Exact ID match.
    expect(resolveJobRole(readJobRoles(), "builder-ui")).toEqual({
      id: "builder-ui",
      label: "Builder UI",
      icon: "layout",
      color: "indigo",
      custom: false,
    });

    // Case-insensitive label match.
    expect(resolveJobRole(readJobRoles(), "  DESIGNER ")).toEqual({
      id: "designer",
      label: "Designer",
      icon: "palette",
      color: "pink",
      custom: false,
    });

    // Renaming a role immediately updates resolution by its stable ID.
    updateJobRole("builder-ui", { label: "Frontend Lead" });
    expect(resolveJobRole(readJobRoles(), "builder-ui")).toEqual({
      id: "builder-ui",
      label: "Frontend Lead",
      icon: "layout",
      color: "indigo",
      custom: false,
    });

    // Deleted role retires its id -> resolves as null (Unassigned); unknown external strings fall back safely.
    const deleted = deleteJobRole("reviewer");
    expect(deleted?.id).toBe("reviewer");
    expect(isRetiredJobRoleId("reviewer")).toBe(true);
    expect(resolveJobRole(readJobRoles(), "reviewer")).toBeNull();
    expect(resolveJobRole(readJobRoles(), "Release Shepherd")).toEqual({
      id: "Release Shepherd",
      label: "Release Shepherd",
      icon: "tag",
      color: "neutral",
      custom: true,
    });
  });

  it("never reuses retired role IDs and supports Undo via restoreJobRole (P2 #1)", () => {
    const old = addJobRole({ label: "Release Lead", icon: "wrench", color: "orange" });
    updateJobRole(old.id, { label: "Release Steward" });
    const removed = deleteJobRole(old.id);
    expect(removed?.id).toBe(old.id);

    const replacement = addJobRole({ label: "Release Lead", icon: "tag", color: "blue" });
    expect(replacement.id).not.toBe(old.id);
    expect(resolveJobRole(readJobRoles(), old.id)).toBeNull();
    expect(resolveJobRole(readJobRoles(), replacement.id)?.label).toBe("Release Lead");

    // Custom retired ID remains retired even after resetJobRoles().
    resetJobRoles();
    expect(isRetiredJobRoleId(old.id)).toBe(true);
    expect(resolveJobRole(readJobRoles(), old.id)).toBeNull();

    // Undo / restoreJobRole un-retires the deleted role ID cleanly.
    const restored = restoreJobRole(removed!, 2);
    expect(restored.id).toBe(old.id);
    expect(isRetiredJobRoleId(old.id)).toBe(false);
    expect(readJobRoles()[2]).toEqual(restored);
    expect(resolveJobRole(readJobRoles(), old.id)?.label).toBe("Release Steward");
  });

  it("strictly validates stored entries on read and falls back in-memory when localStorage fails", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        { id: "pm", label: "  PM  ", icon: "compass", color: "amber" },
        { id: "pm", label: "Duplicate PM", icon: "bot", color: "red" },
        { id: "empty-label", label: "   ", icon: "tag", color: "blue" },
        { id: "clamped", label: "Custom", icon: "bogus-icon", color: "bogus-color" },
        "not-an-object",
      ]),
    );
    expect(readJobRoles()).toEqual([
      { id: "pm", label: "PM", icon: "compass", color: "amber" },
      { id: "clamped", label: "Custom", icon: "tag", color: "neutral" },
    ]);

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    const added = addJobRole({ label: "Ops" });
    expect(readJobRoles().some((r) => r.id === added.id)).toBe(true);
  });

  it("serves readJobRoles from memory while subscribed and invalidates on writes, storage events, and unsubscribe", () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const listener = vi.fn();
    const unsub = subscribeJobRoles(listener);

    const first = readJobRoles();
    expect(getItemSpy).toHaveBeenCalledTimes(1);

    // Repeated reads while subscribed must not hit localStorage.getItem again.
    for (let i = 0; i < 50; i += 1) {
      expect(readJobRoles()).toBe(first);
    }
    expect(getItemSpy).toHaveBeenCalledTimes(1);

    // Local write updates memory immediately without needing a re-read.
    addJobRole({ label: "Triage Lead" });
    expect(readJobRoles().some((r) => r.id === "triage-lead")).toBe(true);
    expect(getItemSpy).toHaveBeenCalledTimes(1);

    // Cross-window storage event invalidates cache and notifies listeners.
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([{ id: "pm", label: "Product Lead", icon: "compass", color: "amber" }]),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }));
    expect(readJobRoles()).toEqual([{ id: "pm", label: "Product Lead", icon: "compass", color: "amber" }]);
    expect(getItemSpy).toHaveBeenCalledTimes(2);

    // Dropping to 0 subscribers invalidates the in-memory gate so direct storage edits are seen.
    unsub();
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([{ id: "ops", label: "Ops", icon: "wrench", color: "green" }]),
    );
    expect(readJobRoles()).toEqual([{ id: "ops", label: "Ops", icon: "wrench", color: "green" }]);
  });

  it("isolates create, rename, delete, restore, and reset per project without affecting other projects or orphaning setup, and survives reload", async () => {
    resetProjectRolesStoreForTest();
    // Seed a custom global role before migrating to prove lossless one-time import.
    addJobRole({ label: "Release Captain", icon: "terminal", color: "green" });
    updateJobRole("pm", { label: "Lead PM" });

    const disk = new Map<string, ProjectRolesPersistenceDoc>();
    const unregister = registerProjectRolesPersistence({
      read: async (projectId) =>
        disk.get(projectId) ?? {
          exists: false,
          revision: 0,
          definitionsMigrated: false,
          baseSkills: ["nexus-bus", "lens-commands"],
          roles: {},
          jobs: [],
          changes: [],
        },
      save: async (projectId, state) => {
        const prev = disk.get(projectId);
        const doc: ProjectRolesPersistenceDoc = {
          exists: true,
          revision: (prev?.revision ?? 0) + 1,
          definitionsMigrated: true,
          baseSkills: [...state.baseSkills],
          definitions: state.definitions ? [...state.definitions] : prev?.definitions,
          retiredRoleIds: state.retiredRoleIds ? [...state.retiredRoleIds] : prev?.retiredRoleIds,
          retiredDefinitions: state.retiredDefinitions
            ? [...state.retiredDefinitions]
            : prev?.retiredDefinitions,
          roles: { ...state.roles },
          jobs: [...state.jobs],
          changes: [...state.changes],
        };
        disk.set(projectId, doc);
        return doc;
      },
      importLegacy: async (projectId, state) => {
        const existing = disk.get(projectId);
        if (existing?.exists && existing.definitionsMigrated) return existing;
        const doc: ProjectRolesPersistenceDoc = {
          exists: true,
          revision: (existing?.revision ?? 0) + 1,
          definitionsMigrated: true,
          baseSkills: [...state.baseSkills],
          definitions: state.definitions ? [...state.definitions] : [...DEFAULT_JOB_ROLES],
          retiredRoleIds: state.retiredRoleIds ? [...state.retiredRoleIds] : [],
          retiredDefinitions: state.retiredDefinitions ? [...state.retiredDefinitions] : [],
          roles: { ...state.roles },
          jobs: [...state.jobs],
          changes: [...state.changes],
        };
        disk.set(projectId, doc);
        return doc;
      },
    });

    try {
      // Hydrate both projects: lossless migration carries global custom role & renamed PM.
      const rolesA = await hydrateProjectJobRoles("proj-a");
      const rolesB = await hydrateProjectJobRoles("proj-b");
      expect(rolesA.find((r) => r.id === "pm")?.label).toBe("Lead PM");
      expect(rolesA.some((r) => r.id === "release-captain")).toBe(true);
      expect(rolesB.find((r) => r.id === "pm")?.label).toBe("Lead PM");
      expect(rolesB.some((r) => r.id === "release-captain")).toBe(true);

      // Attach role setup to pm in proj-a, then rename & delete in proj-a only.
      addRoleSkill("proj-a", "pm", "board-pm");
      const addedA = addProjectJobRole("proj-a", { label: "QA Engineer", icon: "wrench", color: "orange" });
      expect(addedA.id).toBe("qa-engineer");
      updateProjectJobRole("proj-a", "pm", { label: "Program Director", color: "purple" });
      const deletedA = deleteProjectJobRole("proj-a", "pm");
      expect(deletedA?.label).toBe("Program Director");
      await flushProjectRolesSavesForTest();

      // Active lookup & legacy fallback exclude retired ID in proj-a, while history keeps it resolvable.
      expect(isProjectRetiredJobRoleId("proj-a", "pm")).toBe(true);
      expect(resolveProjectJobRole("proj-a", "pm")).toBeNull();
      expect(resolveProjectJobRole("proj-a", "pm", { includeRetired: true })).toEqual({
        id: "pm",
        label: "Program Director",
        icon: "compass",
        color: "purple",
        custom: false,
        retired: true,
      });
      // Setup for pm in proj-a is NOT orphaned/lost.
      expect(readProjectRoles("proj-a").roles.pm?.skills).toEqual(["board-pm"]);

      // Project B is 100% untouched.
      expect(isProjectRetiredJobRoleId("proj-b", "pm")).toBe(false);
      expect(readProjectJobRoles("proj-b").find((r) => r.id === "pm")?.label).toBe("Lead PM");
      expect(readProjectJobRoles("proj-b").some((r) => r.id === "qa-engineer")).toBe(false);

      // Simulate full reload: wipe in-memory & localStorage, re-register persistence, re-hydrate.
      unregister();
      resetProjectRolesStoreForTest();
      const unregister2 = registerProjectRolesPersistence({
        read: async (projectId) => disk.get(projectId)!,
        save: async (projectId) => disk.get(projectId)!,
        importLegacy: async (projectId) => disk.get(projectId)!,
      });
      try {
        const reloadedA = await hydrateProjectJobRoles("proj-a");
        const reloadedB = await hydrateProjectJobRoles("proj-b");
        expect(reloadedA.some((r) => r.id === "pm")).toBe(false);
        expect(reloadedA.some((r) => r.id === "qa-engineer")).toBe(true);
        expect(resolveProjectJobRole("proj-a", "pm", { includeRetired: true })?.label).toBe("Program Director");
        expect(readProjectRoles("proj-a").roles.pm?.skills).toEqual(["board-pm"]);
        expect(reloadedB.find((r) => r.id === "pm")?.label).toBe("Lead PM");
        expect(reloadedB.some((r) => r.id === "qa-engineer")).toBe(false);

        // Restore & reset in proj-a still never affects proj-b.
        restoreProjectJobRole("proj-a", { id: "pm", label: "Program Director", icon: "compass", color: "purple" });
        expect(isProjectRetiredJobRoleId("proj-a", "pm")).toBe(false);
        resetProjectJobRoles("proj-a");
        expect(readProjectJobRoles("proj-a")).toEqual(DEFAULT_JOB_ROLES);
        expect(readProjectJobRoles("proj-b").find((r) => r.id === "pm")?.label).toBe("Lead PM");
      } finally {
        unregister2();
      }
    } finally {
      unregister();
      resetProjectRolesStoreForTest();
    }
  });

  it("still imports legacy global roles when PROJECT_ROLES_MIGRATED_KEY already contains projectId and doc.exists is false", async () => {
    resetProjectRolesStoreForTest();
    addJobRole({ label: "Audit Lead", icon: "shield-check", color: "purple" });
    updateJobRole("pm", { label: "Staff PM" });
    deleteJobRole("assistant");
    // Simulate upgraded profile where project was visited pre-T-1769 without roles.json on disk.
    window.localStorage.setItem(PROJECT_ROLES_MIGRATED_KEY, JSON.stringify(["proj-upgraded"]));

    const disk = new Map<string, ProjectRolesPersistenceDoc>();
    const importLegacy = vi.fn(async (projectId: string, state: {
      baseSkills: readonly string[];
      definitions?: readonly { id: string; label: string; icon: string; color: string }[];
      retiredRoleIds?: readonly string[];
      roles: ProjectRolesPersistenceDoc["roles"];
      jobs: ProjectRolesPersistenceDoc["jobs"];
      changes: ProjectRolesPersistenceDoc["changes"];
    }): Promise<ProjectRolesPersistenceDoc> => {
      const doc: ProjectRolesPersistenceDoc = {
        exists: true,
        revision: 1,
        definitionsMigrated: true,
        baseSkills: [...state.baseSkills],
        definitions: state.definitions as ProjectRolesPersistenceDoc["definitions"],
        retiredRoleIds: state.retiredRoleIds ? [...state.retiredRoleIds] : [],
        retiredDefinitions: [],
        roles: { ...state.roles },
        jobs: [...state.jobs],
        changes: [...state.changes],
      };
      disk.set(projectId, doc);
      return doc;
    });
    const unregister = registerProjectRolesPersistence({
      read: async (projectId) =>
        disk.get(projectId) ?? {
          exists: false,
          revision: 0,
          definitionsMigrated: false,
          baseSkills: ["nexus-bus", "lens-commands"],
          definitions: [...DEFAULT_JOB_ROLES],
          retiredRoleIds: [],
          retiredDefinitions: [],
          roles: {},
          jobs: [],
          changes: [],
        },
      save: async (projectId) => disk.get(projectId)!,
      importLegacy,
    });
    try {
      const hydrated = await hydrateProjectJobRoles("proj-upgraded");
      expect(importLegacy).toHaveBeenCalledTimes(1);
      expect(hydrated.find((r) => r.id === "pm")?.label).toBe("Staff PM");
      expect(hydrated.some((r) => r.id === "audit-lead")).toBe(true);
      expect(hydrated.some((r) => r.id === "assistant")).toBe(false);
      expect(isProjectRetiredJobRoleId("proj-upgraded", "assistant")).toBe(true);
      expect(resolveProjectJobRole("proj-upgraded", "assistant")).toBeNull();
    } finally {
      unregister();
      resetProjectRolesStoreForTest();
    }
  });
});
