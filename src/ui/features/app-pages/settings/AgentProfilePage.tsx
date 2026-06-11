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
      <header className="mb-10 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-medium">Agent profile</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {model.creatingPreset
              ? "Creating a saved profile preset."
              : model.viewingPreset
                ? "Editing a saved profile preset."
                : "Editing the hot current profile."}
          </p>
        </div>
        <div className="flex items-center gap-2">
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
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Trash2 className="size-3.5" />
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
              <Loader2 className="size-3.5 animate-spin" />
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
        <div className="mb-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {model.error}
        </div>
      ) : null}
      {model.status ? (
        <div
          role="status"
          aria-live="polite"
          className="fixed right-6 top-14 z-[100] rounded-md border border-border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-2xl"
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
        <section className="flex min-h-24 items-center gap-2 rounded-lg border bg-card px-4 py-4 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Loading profile
        </section>
      ) : (
        <div className="flex flex-col gap-3">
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
            overseerEnabled={model.overseerEnabled}
            overseerProfiles={model.overseerProfiles}
            peerAuxiliariesEnabled={model.peerAuxiliariesEnabled}
            selectedOverseerProfile={model.selectedOverseerProfile}
            onLoadOverseerProfile={(value) =>
              void model.loadOverseerProfileIntoDraft(value)
            }
            onOpenAuxiliaryProfiles={model.openAuxiliaryProfiles}
            onOverseerChange={model.setOverseerEnabled}
            onPeerAuxiliariesChange={model.setPeerAuxiliariesEnabled}
          />

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="border-b px-4 py-3">
              <h2 className="text-sm font-medium">Instructions</h2>
            </div>
            <Textarea
              value={model.draft.instructions}
              onChange={(event) =>
                model.patchDraft({ instructions: event.target.value })
              }
              readOnly={model.formDisabled}
              spellCheck={false}
              className="min-h-72 w-full resize-y border-0 bg-transparent px-4 py-4 font-mono text-sm leading-6 outline-none read-only:cursor-default read-only:opacity-75"
            />
          </section>
        </div>
      )}
    </div>
  );
}
