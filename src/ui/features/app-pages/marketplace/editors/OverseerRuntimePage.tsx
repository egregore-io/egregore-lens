import {
  ChevronRight,
  Eye,
  Loader2,
} from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type {
  ActiveProfileResult,
  OverseerProfileMeta,
} from "@/ports";
import {
  defaultOverseerProfileBundle,
  formatOverseerProfileDescription,
} from "../../MarketplaceScaffoldViews";
import { AuxReadoutRow } from "./AuxiliaryRows";
import {
  CatalogSection,
  ProfileCatalogRow,
  SectionPlusButton,
} from "../CatalogWidgets";
import {
  DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
  DEFAULT_OVERSEER_PROFILE_ID,
  DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
} from "../model/constants";
import {
  currentOverseerProfileFromActive,
  getActiveOverseerProfileId,
  isDefaultOverseerProfile,
  isOverseerEnabled,
} from "../model/profileHelpers";

export function OverseerRuntimePage({
  activeProfile,
  creatingOverseerProfile,
  deletingProfileId,
  loading,
  overseerProfiles,
  onBack,
  onCreateOverseerProfile,
  onDeleteOverseerProfile,
  onOpenOverseerProfile,
}: {
  activeProfile: ActiveProfileResult | null;
  creatingOverseerProfile: boolean;
  deletingProfileId: string | null;
  loading: boolean;
  overseerProfiles: OverseerProfileMeta[];
  onBack: () => void;
  onCreateOverseerProfile: () => void;
  onDeleteOverseerProfile: (profile: OverseerProfileMeta) => void;
  onOpenOverseerProfile: (profileId: string) => void;
}) {
  const overseerEnabled = isOverseerEnabled(activeProfile);
  const activeOverseerProfileId = getActiveOverseerProfileId(activeProfile);
  const savedCurrentProfile = activeOverseerProfileId
    ? overseerProfiles.find((profile) => profile.id === activeOverseerProfileId)
    : null;
  const runtimeProfile = currentOverseerProfileFromActive(
    activeProfile,
    savedCurrentProfile
      ? {
          ...savedCurrentProfile,
          system_message: "",
          wake_ingress_template: DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
          first_wake_ingress_template:
            DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
          recurring_wake_ingress_template:
            DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
          introspection_request_template:
            DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
        }
      : defaultOverseerProfileBundle(),
  );

  return (
    <div className="mx-auto flex w-full max-w-[860px] flex-col pb-24">
      <Button
        type="button"
        onClick={onBack}
        variant="ghost"
        size="sm"
        className="mb-8 w-fit justify-start px-0 text-muted-foreground hover:text-foreground"
      >
        <span>Profiles</span>
        <ChevronRight className="size-3.5" />
        <span className="text-foreground">Overseer</span>
      </Button>

      <header className="mb-8">
        <div className="mb-3 flex size-12 items-center justify-center rounded-xl bg-secondary text-foreground">
          <Eye className="size-6" />
        </div>
        <h1 className="text-2xl font-semibold">Overseer</h1>
        <p className="mt-2 max-w-[42rem] text-sm leading-6 text-muted-foreground">
          Egregore-native auxiliary runtime for forethought, review, and branch awareness.
        </p>
      </header>

      {loading && !activeProfile ? (
        <section className="flex min-h-24 items-center gap-2 rounded-lg border bg-card px-4 py-4 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Loading auxiliaries
        </section>
      ) : !activeProfile ? (
        <section className="rounded-lg border bg-card px-4 py-8 text-sm text-muted-foreground">
          No active profile is available yet.
        </section>
      ) : (
        <>
          <CatalogSection title="Runtime">
            <div className="overflow-hidden rounded-lg border bg-card">
              <div className="grid min-h-[68px] grid-cols-[2.75rem_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3">
                <div className="flex size-11 items-center justify-center rounded-lg bg-secondary text-foreground">
                  <Eye className="size-6" />
                </div>
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="truncate text-sm font-medium">Overseer</div>
                    {overseerEnabled ? (
                      <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        Enabled
                      </span>
                    ) : null}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    Mounted by agent profiles when enabled.
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    onOpenOverseerProfile(
                      activeOverseerProfileId ||
                        overseerProfiles[0]?.id ||
                        DEFAULT_OVERSEER_PROFILE_ID,
                    )
                  }
                >
                  Open
                </Button>
              </div>
              <div className="divide-y border-t">
                <AuxReadoutRow
                  label="Current auxiliary profile"
                  value={
                    activeOverseerProfileId
                      ? runtimeProfile.name
                      : "Current custom"
                  }
                />
                <AuxReadoutRow
                  label="Model surface"
                  value={runtimeProfile.provider || "inherits profile model"}
                />
                <AuxReadoutRow
                  label="Thinking budget"
                  value={runtimeProfile.reasoning_effort || "auto"}
                />
                <AuxReadoutRow
                  label="Context mode"
                  value={runtimeProfile.context_mode || "summary"}
                />
                <AuxReadoutRow
                  label="Overseer mode"
                  value={runtimeProfile.overseer_mode || "wake"}
                />
                <AuxReadoutRow
                  label="Concurrency"
                  value={runtimeProfile.concurrency || "concurrent"}
                />
                <AuxReadoutRow
                  label="Overseer cadence"
                  value={`awake ${runtimeProfile.overseer_awake || 2}, cadence ${
                    runtimeProfile.overseer_cadence || 5
                  } tool hops`}
                />
              </div>
            </div>
          </CatalogSection>

          <CatalogSection
            title="Auxiliary profiles"
            action={
              <SectionPlusButton
                ariaLabel="Add auxiliary profile"
                loading={creatingOverseerProfile}
                onClick={onCreateOverseerProfile}
              />
            }
          >
            {overseerProfiles.length === 0 ? (
              <div className="px-2 py-8 text-sm text-muted-foreground">
                No Overseer profiles found.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
                {overseerProfiles.map((profile) => (
                  <ProfileCatalogRow
                    key={profile.id}
                    title={profile.name || "Overseer"}
                    description={formatOverseerProfileDescription(profile)}
                    current={profile.id === activeOverseerProfileId}
                    icon={<Eye className="size-6" />}
                    onOpen={() => onOpenOverseerProfile(profile.id)}
                    onDelete={
                      isDefaultOverseerProfile(profile)
                        ? undefined
                        : () => onDeleteOverseerProfile(profile)
                    }
                    deleting={deletingProfileId === profile.id}
                    selecting={false}
                  />
                ))}
              </div>
            )}
          </CatalogSection>
        </>
      )}
    </div>
  );
}
