import { Loader2, Trash2 } from "lucide-react";
import { Button, Textarea } from "@/ui/design/primitives";
import { PromptDialog } from "@/ui/design/patterns";
import { AgentProfileDeleteDialog } from "./profile/AgentProfileDeleteDialog";
import { AgentRuntimeSection } from "./profile/AgentRuntimeSection";
import { AuxiliariesSection } from "./profile/AuxiliariesSection";
import { ProfileBasicsSection } from "./profile/ProfileBasicsSection";
import { UsedByAgentsSection } from "./profile/UsedByAgentsSection";
import { useAgentProfilePageModel } from "./agent-profile/useAgentProfilePageModel";
import type { AgentProfilePageProps } from "./agent-profile/types";

export function AgentProfilePage(props: AgentProfilePageProps = {}) {
  const model = useAgentProfilePageModel(props);

  return (
    <div>
      <PromptDialog
        open={model.importDialogOpen}
        title="Import profile"
        description="Paste a Lens agent profile JSON object."
        confirmLabel="Import"
        multiline
        error={model.importError}
        onSubmit={model.submitImportProfile}
        onCancel={model.cancelImportProfile}
      />
      <header className="lens-settings-page-header-row">
        <div>
          <h1 className="lens-settings-page-title">Agent profile</h1>
          <p className="lens-settings-page-subtitle">
            {model.creatingPreset
              ? "Creating a saved profile preset."
              : model.viewingPreset
                ? "Editing a saved profile preset."
                : "Editing the hot current profile."}
          </p>
        </div>
        <div className="u-row u-gap-2">
          {model.canDeletePreset ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={model.loading || model.saving || model.usingProfile}
              onClick={() => model.setDeleteConfirmOpen(true)}
              title="Delete this saved profile"
            >
              {model.saving ? (
                <Loader2 className="lens-settings-spin-md" />
              ) : (
                <Trash2 className="lens-settings-glyph-md" />
              )}
              Delete
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={model.loading || model.saving || model.usingProfile}
            onClick={model.save}
          >
            {model.saving ? (
              <Loader2 className="lens-settings-spin-md" />
            ) : null}
            {model.creatingPreset
              ? "Create profile"
              : model.viewingPreset
                ? "Save profile"
                : "Save"}
          </Button>
        </div>
      </header>

      {model.error ? (
        <div className="lens-settings-error-banner">
          {model.error}
        </div>
      ) : null}
      {model.status ? (
        <div
          role="status"
          aria-live="polite"
          className="lens-settings-status-toast"
        >
          {model.status}
        </div>
      ) : null}
      <AgentProfileDeleteDialog
        open={model.deleteConfirmOpen}
        name={model.draft.name || "Profile"}
        busy={model.saving}
        onCancel={() => model.setDeleteConfirmOpen(false)}
        onConfirm={() => {
          model.setDeleteConfirmOpen(false);
          void model.deletePreset();
        }}
      />

      {model.loading ? (
        <section className="lens-settings-loading-card">
          <Loader2 className="lens-settings-spin-lg" />
          Loading profile
        </section>
      ) : (
        <div className="lens-settings-stack">
          <ProfileBasicsSection
            copiedProfile={model.copiedProfile}
            creatingPreset={model.creatingPreset}
            disabled={model.formDisabled}
            draft={model.draft}
            loading={model.loading}
            loadingConfig={model.loadingConfig}
            profiles={model.profiles}
            providerGroups={model.providerGroups}
            saving={model.saving}
            scaffoldProfiles={model.scaffoldProfiles}
            selectedConfigId={model.selectedConfigId}
            viewingPreset={model.viewingPreset}
            onChangeScaffoldProfile={(profileId) =>
              void model.changeScaffoldProfile(profileId)
            }
            onCopyProfile={model.copyProfile}
            onImportProfile={model.importProfile}
            onLoadProfileConfiguration={model.loadProfileConfiguration}
            onPatchDraft={model.patchDraft}
            onReturnToCurrentProfile={model.returnToCurrentProfile}
          />

          <UsedByAgentsSection agents={model.agentsUsingProfile} />

          <AgentRuntimeSection
            agentSettings={model.draft.agent_settings}
            disabled={model.formDisabled}
            onChange={model.setAgentSetting}
          />

          <AuxiliariesSection
            activeOverseerProfileId={model.activeOverseerProfileId}
            disabled={model.formDisabled}
            contextPagerEnabled={model.contextPagerEnabled}
            overseerEnabled={model.overseerEnabled}
            overseerProfiles={model.overseerProfiles}
            peerAuxiliariesEnabled={model.peerAuxiliariesEnabled}
            selectedOverseerProfile={model.selectedOverseerProfile}
            onContextPagerChange={model.setContextPagerEnabled}
            onLoadOverseerProfile={(value) =>
              void model.loadOverseerProfileIntoDraft(value)
            }
            onOpenAuxiliaryProfiles={model.openAuxiliaryProfiles}
            onOverseerChange={model.setOverseerEnabled}
            onPeerAuxiliariesChange={model.setPeerAuxiliariesEnabled}
          />

          <section className="lens-settings-section">
            <div className="lens-settings-section-head">
              <h2 className="lens-settings-section-title">Instructions</h2>
            </div>
            <Textarea
              value={model.draft.instructions}
              onChange={(event) =>
                model.patchDraft({ instructions: event.target.value })
              }
              readOnly={model.formDisabled}
              spellCheck={false}
              className="lens-settings-instructions-textarea"
            />
          </section>
        </div>
      )}
    </div>
  );
}
