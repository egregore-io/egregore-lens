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
    <div className="lens-market-editor-page" style={{ maxWidth: 860 }}>
      <Button
        type="button"
        onClick={onBack}
        variant="ghost"
        size="sm"
        className="lens-market-back-btn"
      >
        <span>Profiles</span>
        <ChevronRight className="lens-market-back-chevron" />
        <span style={{ color: "var(--lens-text-primary)" }}>Overseer</span>
      </Button>

      <header className="lens-market-runtime-header">
        <div className="lens-market-runtime-icon">
          <Eye className="lens-market-header-icon-glyph" />
        </div>
        <h1 className="lens-market-page-header-title">Overseer</h1>
        <p className="lens-market-page-header-desc">
          Egregore-native auxiliary runtime for forethought, review, and branch awareness.
        </p>
      </header>

      {loading && !activeProfile ? (
        <section className="lens-market-status-card">
          <Loader2 className="lens-market-status-spinner" />
          Loading auxiliaries
        </section>
      ) : !activeProfile ? (
        <section className="lens-market-empty-card">
          No active profile is available yet.
        </section>
      ) : (
        <>
          <CatalogSection title="Runtime">
            <div className="lens-market-card">
              <div className="lens-market-runtime-row">
                <div className="lens-market-catalog-icon">
                  <Eye className="lens-market-header-icon-glyph" />
                </div>
                <div className="lens-market-catalog-text">
                  <div className="lens-market-catalog-title-row">
                    <div className="lens-market-catalog-title">Overseer</div>
                    {overseerEnabled ? (
                      <span className="lens-market-catalog-badge">
                        Enabled
                      </span>
                    ) : null}
                  </div>
                  <div className="lens-market-catalog-description">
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
              <div className="lens-market-card-divide" style={{ borderTop: "1px solid var(--lens-border-subtle)" }}>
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
              <div className="lens-market-loading-row">
                No Overseer profiles found.
              </div>
            ) : (
              <div className="lens-market-row-grid">
                {overseerProfiles.map((profile) => (
                  <ProfileCatalogRow
                    key={profile.id}
                    title={profile.name || "Overseer"}
                    description={formatOverseerProfileDescription(profile)}
                    current={profile.id === activeOverseerProfileId}
                    icon={<Eye className="lens-market-header-icon-glyph" />}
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
