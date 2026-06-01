import {
  useCallback,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  ActiveProfileResult,
  OverseerProfileBundle,
  OverseerProfileMeta,
  ProfileManagerPort,
} from "@/ports";
import { uniqueProfileName } from "../../MarketplaceScaffoldViews";
import {
  DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
  DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
} from "./constants";
import {
  getActiveOverseerProfileId,
  isDefaultOverseerProfile,
} from "./profileHelpers";
import type { MarketplaceView } from "./types";

type OverseerActionParams = {
  currentOverseerDraftProfileId: string | null;
  overseerProfiles: OverseerProfileMeta[];
  profileManager: ProfileManagerPort;
  refresh: (preferredScaffoldProfileId?: unknown) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  selectedOverseerProfile: OverseerProfileBundle | null;
  setActiveProfile: Dispatch<SetStateAction<ActiveProfileResult | null>>;
  setCurrentOverseerDraftProfileId: Dispatch<SetStateAction<string | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setSavingId: Dispatch<SetStateAction<string | null>>;
  setSelectedOverseerProfile: Dispatch<
    SetStateAction<OverseerProfileBundle | null>
  >;
  setView: Dispatch<SetStateAction<MarketplaceView>>;
};

export function useMarketplaceOverseerActions({
  currentOverseerDraftProfileId,
  overseerProfiles,
  profileManager,
  refresh,
  refreshProfiles,
  selectedOverseerProfile,
  setActiveProfile,
  setCurrentOverseerDraftProfileId,
  setError,
  setLoading,
  setSavingId,
  setSelectedOverseerProfile,
  setView,
}: OverseerActionParams) {
  const createOverseerProfile = useCallback(() => {
    setError(null);
    const now = Date.now();
    setSelectedOverseerProfile({
      id: "",
      name: uniqueProfileName(
        "New Overseer profile",
        overseerProfiles.map((profile) => profile.name),
      ),
      provider: null,
      reasoning_effort: "auto",
      context_mode: "summary",
      overseer_mode: "wake",
      concurrency: "concurrent",
      first_wake: 2,
      cadence: 5,
      max_tool_failures: null,
      consecutive_tool_failures: null,
      overseer_awake: 2,
      overseer_cadence: 5,
      overseer_token_threshold: null,
      system_message: null,
      wake_ingress_template: DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
      first_wake_ingress_template:
        DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
      recurring_wake_ingress_template:
        DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
      introspection_request_template:
        DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
      prompt_path: null,
      private_scaffold_profile_id: null,
      builtin: false,
      created_at: now,
      updated_at: now,
    });
    setCurrentOverseerDraftProfileId(null);
    setView({ kind: "overseer-profile", profileId: "" });
  }, [
    overseerProfiles,
    setCurrentOverseerDraftProfileId,
    setError,
    setSelectedOverseerProfile,
    setView,
  ]);

  const openOverseerProfile = useCallback(
    async (profileId: string) => {
      setLoading(true);
      setError(null);
      try {
        const bundle = await profileManager.getOverseerProfile(profileId);
        setSelectedOverseerProfile(bundle);
        setCurrentOverseerDraftProfileId(null);
        setView({ kind: "overseer-profile", profileId: bundle.id });
      } catch (e) {
        setError(String(e));
      } finally {
        setLoading(false);
      }
    },
    [
      profileManager,
      setCurrentOverseerDraftProfileId,
      setError,
      setLoading,
      setSelectedOverseerProfile,
      setView,
    ],
  );

  const loadOverseerProfileIntoCurrent = useCallback(
    async (profileId: string) => {
      setSavingId(profileId);
      setError(null);
      try {
        const active = await profileManager.applyOverseerProfile(profileId, null);
        setActiveProfile(active);
        setCurrentOverseerDraftProfileId(profileId);
        await refreshProfiles();
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      profileManager,
      refreshProfiles,
      setActiveProfile,
      setCurrentOverseerDraftProfileId,
      setError,
      setSavingId,
    ],
  );

  const saveCurrentOverseerProfile = useCallback(
    async (bundle: OverseerProfileBundle) => {
      setSavingId(bundle.id);
      setError(null);
      try {
        const active = await profileManager.saveCurrentOverseerProfileBundle({
          name: bundle.name || "Current Overseer",
          provider: bundle.provider,
          reasoning_effort: bundle.reasoning_effort,
          context_mode: bundle.context_mode,
          overseer_mode: bundle.overseer_mode,
          concurrency: bundle.concurrency,
          first_wake: bundle.first_wake ?? bundle.overseer_awake,
          cadence: bundle.cadence ?? bundle.overseer_cadence,
          max_tool_failures: bundle.max_tool_failures ?? null,
          consecutive_tool_failures: bundle.consecutive_tool_failures ?? null,
          overseer_awake: bundle.first_wake ?? bundle.overseer_awake,
          overseer_cadence: bundle.cadence ?? bundle.overseer_cadence,
          overseer_token_threshold: bundle.overseer_token_threshold ?? null,
          system_message: bundle.system_message,
          wake_ingress_template: bundle.wake_ingress_template,
          first_wake_ingress_template: bundle.first_wake_ingress_template,
          recurring_wake_ingress_template:
            bundle.recurring_wake_ingress_template,
          introspection_request_template: bundle.introspection_request_template,
          prompt_path: bundle.prompt_path,
          private_scaffold_profile_id: bundle.private_scaffold_profile_id,
          profile_id: null,
          target_profile_id: null,
        });
        const activeOverseerId = getActiveOverseerProfileId(active);
        const latest = activeOverseerId
          ? await profileManager.getOverseerProfile(activeOverseerId)
          : {
              ...bundle,
              id: activeOverseerId ?? bundle.id,
            };
        setActiveProfile(active);
        setSelectedOverseerProfile(latest);
        setCurrentOverseerDraftProfileId(latest.id);
        await refreshProfiles();
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      profileManager,
      refreshProfiles,
      setActiveProfile,
      setCurrentOverseerDraftProfileId,
      setError,
      setSavingId,
      setSelectedOverseerProfile,
    ],
  );

  const saveOverseerProfile = useCallback(
    async (bundle: OverseerProfileBundle) => {
      setSavingId(bundle.id);
      setError(null);
      try {
        console.info("[profiles] saving overseer profile", {
          id: bundle.id || null,
          name: bundle.name,
        });
        const saved = await profileManager.saveOverseerProfileBundle({
          name: bundle.name || "Overseer",
          provider: bundle.provider,
          reasoning_effort: bundle.reasoning_effort,
          context_mode: bundle.context_mode,
          overseer_mode: bundle.overseer_mode,
          concurrency: bundle.concurrency,
          first_wake: bundle.first_wake ?? bundle.overseer_awake,
          cadence: bundle.cadence ?? bundle.overseer_cadence,
          max_tool_failures: bundle.max_tool_failures ?? null,
          consecutive_tool_failures: bundle.consecutive_tool_failures ?? null,
          overseer_awake: bundle.first_wake ?? bundle.overseer_awake,
          overseer_cadence: bundle.cadence ?? bundle.overseer_cadence,
          overseer_token_threshold: bundle.overseer_token_threshold ?? null,
          system_message: bundle.system_message,
          wake_ingress_template: bundle.wake_ingress_template,
          first_wake_ingress_template: bundle.first_wake_ingress_template,
          recurring_wake_ingress_template:
            bundle.recurring_wake_ingress_template,
          introspection_request_template: bundle.introspection_request_template,
          prompt_path: bundle.prompt_path,
          private_scaffold_profile_id: bundle.private_scaffold_profile_id,
          profile_id: bundle.id || null,
        });
        const latest = await profileManager.getOverseerProfile(saved.id);
        setSelectedOverseerProfile(latest);
        setCurrentOverseerDraftProfileId(null);
        setView({ kind: "overseer-profile", profileId: saved.id });
        console.info("[profiles] saved overseer profile", {
          id: latest.id,
          name: latest.name,
        });
        await refresh();
      } catch (e) {
        console.error("[profiles] failed to save overseer profile", e);
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      profileManager,
      refresh,
      setCurrentOverseerDraftProfileId,
      setError,
      setSavingId,
      setSelectedOverseerProfile,
      setView,
    ],
  );

  const removeOverseerProfile = useCallback(
    async (profile: OverseerProfileBundle | OverseerProfileMeta) => {
      if (isDefaultOverseerProfile(profile)) return;
      setSavingId(profile.id);
      setError(null);
      try {
        await profileManager.deleteOverseerProfile(profile.id);
        if (selectedOverseerProfile?.id === profile.id) {
          setSelectedOverseerProfile(null);
          setView({ kind: "auxiliaries" });
        }
        if (currentOverseerDraftProfileId === profile.id) {
          setCurrentOverseerDraftProfileId(null);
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
      currentOverseerDraftProfileId,
      profileManager,
      refresh,
      refreshProfiles,
      selectedOverseerProfile?.id,
      setCurrentOverseerDraftProfileId,
      setError,
      setSavingId,
      setSelectedOverseerProfile,
      setView,
    ],
  );

  return {
    createOverseerProfile,
    loadOverseerProfileIntoCurrent,
    openOverseerProfile,
    removeOverseerProfile,
    saveCurrentOverseerProfile,
    saveOverseerProfile,
  };
}
