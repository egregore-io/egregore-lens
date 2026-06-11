import { Wrench } from "lucide-react";
import "./app-pages.css";
import "./marketplace/marketplace.css";
import { ScaffoldDetailPage } from "./MarketplaceScaffoldViews";
import { AgentProfilePage } from "./settings/AgentProfilePage";
import {
  ProfileDeleteDialog,
} from "./marketplace/CatalogWidgets";
import {
  CREATE_AGENT_PROFILE_ID,
  CREATE_OVERSEER_PROFILE_ID,
  CREATE_SCAFFOLD_PROFILE_ID,
} from "./marketplace/model/constants";
import {
  OverseerProfilePage,
} from "./marketplace/editors/OverseerProfilePage";
import {
  OverseerRuntimePage,
} from "./marketplace/editors/OverseerRuntimePage";
import { ScaffoldProfilePage } from "./marketplace/editors/ScaffoldProfilePage";
import {
  isOverseerEnabled,
} from "./marketplace/model/profileHelpers";
import { ProfilesCatalog } from "./marketplace/ProfilesCatalog";
import { ScaffoldsMarketplace } from "./marketplace/ScaffoldsMarketplace";
import type { CatalogTab } from "./marketplace/model/types";
import { useMarketplacePageModel } from "./marketplace/model/useMarketplacePageModel";
export function MarketplacePage({ initialTab }: { initialTab: CatalogTab }) {
  const {
    addScaffold,
    activeProfile,
    activeScaffoldProfileId,
    agentProfiles,
    confirmProfileDelete,
    createAgentProfile,
    createOverseerProfile,
    createScaffoldProfile,
    currentOverseerDraftProfileId,
    deleteRequest,
    error,
    filteredScaffolds,
    loading,
    loadOverseerProfileIntoCurrent,
    openOverseerProfile,
    openScaffoldProfile,
    overseerProfiles,
    persistScaffoldProfile,
    profileByScaffoldProfileId,
    profileManager,
    query,
    refresh,
    savingId,
    scaffoldProfiles,
    scaffolds,
    schemaById,
    selectedScaffold,
    selectedScaffoldProfile,
    selectedOverseerProfile,
    selectedSchema,
    setDeleteRequest,
    setQuery,
    setView,
    saveCurrentOverseerProfile,
    saveOverseerProfile,
    surfaceById,
    switchAgentProfile,
    switchingProfileId,
    removeScaffold,
    view,
    tab,
    updateScaffoldConfig,
  } = useMarketplacePageModel({ initialTab });

  return (
    <div className="lens-market-page">
      <section className="lens-market-page-body">
        <div className="lens-market-page-scroll">
          <div
            className="lens-market-page-inner"
            style={{
              /* lens-style-allow: dynamic max-width driven by view kind */
              maxWidth: view.kind === "overseer-profile" ? 1180 : 860,
            }}
          >
            {error && (
              <div className="lens-market-error">
                {error}
              </div>
            )}

            {view.kind === "auxiliaries" ? (
              <OverseerRuntimePage
                activeProfile={activeProfile}
                creatingOverseerProfile={savingId === CREATE_OVERSEER_PROFILE_ID}
                deletingProfileId={savingId}
                loading={loading}
                overseerProfiles={overseerProfiles}
                onBack={() => setView({ kind: "catalog" })}
                onCreateOverseerProfile={() => void createOverseerProfile()}
                onDeleteOverseerProfile={(profile) =>
                  setDeleteRequest({ kind: "overseer", profile })
                }
                onOpenOverseerProfile={(profileId) =>
                  void openOverseerProfile(profileId)
                }
              />
            ) : view.kind === "overseer-profile" && selectedOverseerProfile ? (
              <OverseerProfilePage
                activeProfile={activeProfile}
                bundle={selectedOverseerProfile}
                forceEditable={currentOverseerDraftProfileId === selectedOverseerProfile.id}
                isSaving={savingId === selectedOverseerProfile.id}
                profileManager={profileManager}
                onBack={() => setView({ kind: "auxiliaries" })}
                onLoad={() =>
                  void loadOverseerProfileIntoCurrent(selectedOverseerProfile.id)
                }
                onDelete={() =>
                  setDeleteRequest({
                    kind: "overseer",
                    profile: selectedOverseerProfile,
                  })
                }
                onSaveCurrent={(bundle) => void saveCurrentOverseerProfile(bundle)}
                onSaveProfile={(bundle) => void saveOverseerProfile(bundle)}
              />
            ) : view.kind === "agent-current" ? (
              <AgentProfilePage key="agent:current" onSaved={refresh} />
            ) : view.kind === "agent" ? (
              <AgentProfilePage
                key={`agent:${view.profileId}`}
                initialProfileId={view.profileId}
                onSaved={refresh}
                onDeleted={() => {
                  setView({ kind: "catalog" });
                  void refresh();
                }}
              />
            ) : view.kind === "agent-draft" ? (
              <AgentProfilePage
                key={view.draftKey}
                initialDraftProfile={view.draft}
                onSaved={refresh}
              />
            ) : view.kind === "scaffold-profile" &&
              tab === "profiles" &&
              selectedScaffoldProfile ? (
              <ScaffoldProfilePage
                bundle={selectedScaffoldProfile}
                filteredScaffolds={filteredScaffolds}
                loading={loading}
                query={query}
                savingId={savingId}
                schemaById={schemaById}
                scaffolds={scaffolds}
                surfaceById={surfaceById}
                onAddScaffold={(scaffoldId) => void addScaffold(scaffoldId)}
                onSaveProfile={(bundle) => void persistScaffoldProfile(bundle)}
                onOpenCatalog={() => setView({ kind: "catalog" })}
                onDelete={() =>
                  setDeleteRequest({
                    kind: "scaffold",
                    profile: selectedScaffoldProfile,
                  })
                }
                onOpenScaffold={(scaffoldId) =>
                  setView({
                    kind: "scaffold-config",
                    profileId: selectedScaffoldProfile.id,
                    scaffoldId,
                  })
                }
                onQueryChange={setQuery}
              />
            ) : view.kind === "scaffold-config" &&
              selectedScaffoldProfile &&
              selectedScaffold ? (
              <ScaffoldDetailPage
                config={
                  selectedScaffoldProfile.scaffold_configs[selectedScaffold.id] ?? {}
                }
                description={
                  selectedSchema?.description ||
                  selectedScaffold.description ||
                  selectedScaffold.id
                }
                enabled={selectedScaffoldProfile.scaffolds.includes(
                  selectedScaffold.id,
                )}
                icon={
                  (() => {
                    const surface = surfaceById.get(selectedScaffold.id);
                    const Icon = surface?.Icon ?? Wrench;
                    return <Icon style={{ width: 32, height: 32 }} />;
                  })()
                }
                isSaving={savingId === selectedScaffold.id}
                onBack={() =>
                  tab === "scaffolds"
                    ? setView({ kind: "catalog" })
                    : setView({
                        kind: "scaffold-profile",
                        profileId: selectedScaffoldProfile.id,
                      })
                }
                onConfigChange={(fieldName, value) =>
                  void updateScaffoldConfig(selectedScaffold.id, fieldName, value)
                }
                onToggle={() =>
                  selectedScaffoldProfile.scaffolds.includes(selectedScaffold.id)
                    ? void removeScaffold(selectedScaffold.id)
                    : void addScaffold(selectedScaffold.id)
                }
                schema={selectedSchema}
                title={selectedSchema?.label ?? selectedScaffold.label}
                rootLabel={
                  tab === "scaffolds" ? "Scaffolds" : selectedScaffoldProfile.name
                }
              />
            ) : tab === "scaffolds" && selectedScaffoldProfile ? (
              <ScaffoldsMarketplace
                activeScaffolds={new Set(selectedScaffoldProfile.scaffolds)}
                filteredScaffolds={filteredScaffolds}
                loading={loading}
                onAddScaffold={(scaffoldId) => void addScaffold(scaffoldId)}
                onOpenScaffold={(scaffoldId) =>
                  setView({
                    kind: "scaffold-config",
                    profileId: selectedScaffoldProfile.id,
                    scaffoldId,
                  })
                }
                onRemoveScaffold={(scaffoldId) => void removeScaffold(scaffoldId)}
                onQueryChange={setQuery}
                query={query}
                savingId={savingId}
                schemaById={schemaById}
                surfaceById={surfaceById}
              />
            ) : (
              <ProfilesCatalog
                activeProfile={activeProfile}
                activeScaffoldProfileId={activeScaffoldProfileId}
                overseerEnabled={isOverseerEnabled(activeProfile)}
                loading={loading}
                profiles={agentProfiles}
                scaffoldProfiles={scaffoldProfiles}
                deletingProfileId={savingId}
                switchingProfileId={switchingProfileId}
                profileByScaffoldProfileId={profileByScaffoldProfileId}
                onOpenCurrentAgent={() => setView({ kind: "agent-current" })}
                onOpenAgent={(profileId) => setView({ kind: "agent", profileId })}
                onCreateAgent={createAgentProfile}
                onDeleteAgent={(profile) =>
                  setDeleteRequest({ kind: "agent", profile })
                }
                onOpenAuxiliaries={() => setView({ kind: "auxiliaries" })}
                onSwitchAgent={(profileId) => void switchAgentProfile(profileId)}
                onCreateScaffoldProfile={() => void createScaffoldProfile()}
                onDeleteScaffoldProfile={(profile) =>
                  setDeleteRequest({ kind: "scaffold", profile })
                }
                onOpenScaffoldProfile={(profileId) =>
                  void openScaffoldProfile(profileId)
                }
                creatingAgent={savingId === CREATE_AGENT_PROFILE_ID}
                creatingScaffold={savingId === CREATE_SCAFFOLD_PROFILE_ID}
              />
            )}
          </div>
        </div>
      </section>
      <ProfileDeleteDialog
        request={deleteRequest}
        busy={Boolean(deleteRequest && savingId === deleteRequest.profile.id)}
        onCancel={() => setDeleteRequest(null)}
        onConfirm={confirmProfileDelete}
      />
    </div>
  );
}
