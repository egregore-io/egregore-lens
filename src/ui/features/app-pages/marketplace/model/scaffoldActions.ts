import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type {
  ProfileManagerPort,
  ScaffoldProfileBundle,
  ScaffoldProfileMeta,
} from "@/ports";
import { uniqueProfileName } from "../../MarketplaceScaffoldViews";
import { DEFAULT_SCAFFOLD_PROFILE_ID } from "./constants";
import { isDefaultScaffoldProfile } from "./profileHelpers";
import type { CatalogTab, MarketplaceView } from "./types";

type ScaffoldActionParams = {
  activeScaffoldProfileId: string;
  profileManager: ProfileManagerPort;
  refresh: (preferredScaffoldProfileId?: unknown) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  savingId: string | null;
  scaffoldProfiles: ScaffoldProfileMeta[];
  selectedScaffoldProfile: ScaffoldProfileBundle | null;
  selectedScaffoldProfileIdRef: MutableRefObject<string | null>;
  setError: Dispatch<SetStateAction<string | null>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setSavingId: Dispatch<SetStateAction<string | null>>;
  setSelectedScaffoldProfile: Dispatch<
    SetStateAction<ScaffoldProfileBundle | null>
  >;
  setView: Dispatch<SetStateAction<MarketplaceView>>;
  tab: CatalogTab;
};

export function useMarketplaceScaffoldActions({
  activeScaffoldProfileId,
  profileManager,
  refresh,
  refreshProfiles,
  savingId,
  scaffoldProfiles,
  selectedScaffoldProfile,
  selectedScaffoldProfileIdRef,
  setError,
  setLoading,
  setSavingId,
  setSelectedScaffoldProfile,
  setView,
  tab,
}: ScaffoldActionParams) {
  const createScaffoldProfile = useCallback(() => {
    setError(null);
    const source = selectedScaffoldProfile;
    const now = Date.now();
    setSelectedScaffoldProfile({
      id: "",
      name: uniqueProfileName(
        "New scaffold profile",
        scaffoldProfiles.map((profile) => profile.name),
      ),
      scaffolds: source?.scaffolds ?? [],
      scaffold_configs: source?.scaffold_configs ?? {},
      instruction_profile_name:
        source?.instruction_profile_name ?? "Default scaffold instructions",
      instructions: source?.instructions ?? "",
      builtin: false,
      created_at: now,
      updated_at: now,
    });
    setView({ kind: "scaffold-profile", profileId: "" });
  }, [
    scaffoldProfiles,
    selectedScaffoldProfile,
    setError,
    setSelectedScaffoldProfile,
    setView,
  ]);

  const openScaffoldProfile = useCallback(
    async (profileId: string) => {
      selectedScaffoldProfileIdRef.current = profileId;
      setLoading(true);
      setError(null);
      try {
        const bundle = await profileManager.getScaffoldProfile(profileId).catch(() =>
          profileManager.getScaffoldProfile(DEFAULT_SCAFFOLD_PROFILE_ID),
        );
        setSelectedScaffoldProfile(bundle);
        setView({ kind: "scaffold-profile", profileId: bundle.id });
      } catch (e) {
        setError(String(e));
      } finally {
        setLoading(false);
      }
    },
    [
      profileManager,
      selectedScaffoldProfileIdRef,
      setError,
      setLoading,
      setSelectedScaffoldProfile,
      setView,
    ],
  );

  const persistScaffoldProfile = useCallback(
    async (bundle: ScaffoldProfileBundle) => {
      selectedScaffoldProfileIdRef.current = bundle.id;
      setSavingId(bundle.id);
      setError(null);
      const payload = {
        name: bundle.name || "default",
        scaffolds: bundle.scaffolds,
        scaffold_configs: bundle.scaffold_configs,
        instruction_profile_name:
          bundle.instruction_profile_name ?? "Default scaffold instructions",
        instructions: bundle.instructions ?? "",
        profile_id: bundle.id || null,
      };
      try {
        console.info("[profiles] saving scaffold profile", {
          id: bundle.id || null,
          name: payload.name,
          scaffolds: payload.scaffolds.length,
        });
        const savedMeta = await profileManager.saveScaffoldProfileBundle(payload);
        if (bundle.id === activeScaffoldProfileId) {
          await profileManager.saveCurrentScaffoldProfileBundle(payload);
        }
        const saved = await profileManager.getScaffoldProfile(savedMeta.id);
        selectedScaffoldProfileIdRef.current = saved.id;
        setSelectedScaffoldProfile(saved);
        setView({ kind: "scaffold-profile", profileId: saved.id });
        console.info("[profiles] saved scaffold profile", {
          id: saved.id,
          name: saved.name,
        });
        await refreshProfiles();
        return saved;
      } catch (e) {
        console.error("[profiles] failed to save scaffold profile", e);
        throw e;
      } finally {
        setSavingId(null);
      }
    },
    [
      activeScaffoldProfileId,
      profileManager,
      refreshProfiles,
      selectedScaffoldProfileIdRef,
      setError,
      setSavingId,
      setSelectedScaffoldProfile,
      setView,
    ],
  );

  const removeScaffoldProfile = useCallback(
    async (profile: ScaffoldProfileBundle | ScaffoldProfileMeta) => {
      if (isDefaultScaffoldProfile(profile)) return;
      setSavingId(profile.id);
      setError(null);
      try {
        await profileManager.deleteScaffoldProfile(profile.id);
        if (selectedScaffoldProfile?.id === profile.id) {
          setSelectedScaffoldProfile(null);
          setView({ kind: "catalog" });
        }
        await refresh();
        await refreshProfiles();
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      profileManager,
      refresh,
      refreshProfiles,
      selectedScaffoldProfile?.id,
      setError,
      setSavingId,
      setSelectedScaffoldProfile,
      setView,
    ],
  );

  const addScaffold = useCallback(
    async (scaffoldId: string) => {
      if (!selectedScaffoldProfile || savingId) {
        return;
      }
      if (selectedScaffoldProfile.scaffolds.includes(scaffoldId)) {
        setView({
          kind: "scaffold-config",
          profileId: selectedScaffoldProfile.id,
          scaffoldId,
        });
        return;
      }
      if (!selectedScaffoldProfile.id) {
        setSelectedScaffoldProfile({
          ...selectedScaffoldProfile,
          scaffolds: [...selectedScaffoldProfile.scaffolds, scaffoldId],
          updated_at: Date.now(),
        });
        setView({
          kind: "scaffold-config",
          profileId: "",
          scaffoldId,
        });
        return;
      }
      setSavingId(scaffoldId);
      setError(null);
      try {
        const saved = await persistScaffoldProfile({
          ...selectedScaffoldProfile,
          scaffolds: [...selectedScaffoldProfile.scaffolds, scaffoldId],
        });
        setView({
          kind: "scaffold-config",
          profileId: saved.id,
          scaffoldId,
        });
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      persistScaffoldProfile,
      savingId,
      selectedScaffoldProfile,
      setError,
      setSavingId,
      setSelectedScaffoldProfile,
      setView,
    ],
  );

  const removeScaffold = useCallback(
    async (scaffoldId: string) => {
      if (!selectedScaffoldProfile || savingId) return;
      const nextConfigs = { ...selectedScaffoldProfile.scaffold_configs };
      delete nextConfigs[scaffoldId];
      if (!selectedScaffoldProfile.id) {
        setSelectedScaffoldProfile({
          ...selectedScaffoldProfile,
          scaffolds: selectedScaffoldProfile.scaffolds.filter(
            (id) => id !== scaffoldId,
          ),
          scaffold_configs: nextConfigs,
          updated_at: Date.now(),
        });
        setView(
          tab === "scaffolds"
            ? { kind: "catalog" }
            : { kind: "scaffold-profile", profileId: "" },
        );
        return;
      }
      setSavingId(scaffoldId);
      setError(null);
      try {
        const saved = await persistScaffoldProfile({
          ...selectedScaffoldProfile,
          scaffolds: selectedScaffoldProfile.scaffolds.filter(
            (id) => id !== scaffoldId,
          ),
          scaffold_configs: nextConfigs,
        });
        setView(
          tab === "scaffolds"
            ? { kind: "catalog" }
            : { kind: "scaffold-profile", profileId: saved.id },
        );
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      persistScaffoldProfile,
      savingId,
      selectedScaffoldProfile,
      setError,
      setSavingId,
      setSelectedScaffoldProfile,
      setView,
      tab,
    ],
  );

  const updateScaffoldConfig = useCallback(
    async (scaffoldId: string, fieldName: string, value: unknown) => {
      if (!selectedScaffoldProfile || savingId) {
        return;
      }
      const nextConfigs = {
        ...selectedScaffoldProfile.scaffold_configs,
        [scaffoldId]: {
          ...(selectedScaffoldProfile.scaffold_configs[scaffoldId] ?? {}),
          [fieldName]: value,
        },
      };
      const nextBundle: ScaffoldProfileBundle = {
        ...selectedScaffoldProfile,
        scaffold_configs: nextConfigs,
        updated_at: Date.now(),
      };
      if (!selectedScaffoldProfile.id) {
        setSelectedScaffoldProfile(nextBundle);
        return;
      }
      setSavingId(scaffoldId);
      setError(null);
      try {
        await persistScaffoldProfile(nextBundle);
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      persistScaffoldProfile,
      savingId,
      selectedScaffoldProfile,
      setError,
      setSavingId,
      setSelectedScaffoldProfile,
    ],
  );

  return {
    addScaffold,
    createScaffoldProfile,
    openScaffoldProfile,
    persistScaffoldProfile,
    removeScaffold,
    removeScaffoldProfile,
    updateScaffoldConfig,
  };
}
