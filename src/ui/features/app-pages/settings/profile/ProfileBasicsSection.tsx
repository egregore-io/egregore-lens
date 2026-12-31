import { CopyWord } from "@/ui/design/motion/CopyWords";
import { Copy, RotateCcw, Upload } from "lucide-react";
import type {
  ProfileBundle,
  ProfileMeta,
  ScaffoldProfileMeta,
  StoredCallMode,
} from "@/ports";
import type { ProviderGroup } from "@/lib/types";
import { IconAction, SelectRow, TextInputRow } from "../controls";
import { ProfilePresetSelect } from "./ProfilePresetSelect";
import { ProviderModelRows } from "./ProviderModelRows";
import {
  formatScaffoldProfileName,
  normalizeScaffoldProfileId,
  normalizeStoredCallMode,
} from "./utils";

export function ProfileBasicsSection({
  copiedProfile,
  creatingPreset,
  disabled,
  draft,
  loading,
  loadingConfig,
  onChangeScaffoldProfile,
  onCopyProfile,
  onImportProfile,
  onLoadProfileConfiguration,
  onPatchDraft,
  onReturnToCurrentProfile,
  profiles,
  providerGroups,
  saving,
  scaffoldProfiles,
  selectedConfigId,
  viewingPreset,
}: {
  copiedProfile: boolean;
  creatingPreset: boolean;
  disabled?: boolean;
  draft: ProfileBundle;
  loading: boolean;
  loadingConfig: boolean;
  onChangeScaffoldProfile: (profileId: string) => void;
  onCopyProfile: () => void;
  onImportProfile: () => void;
  onLoadProfileConfiguration: (profileId: string) => void;
  onPatchDraft: (patch: Partial<ProfileBundle>) => void;
  onReturnToCurrentProfile: () => void;
  profiles: ProfileMeta[];
  providerGroups: ProviderGroup[];
  saving: boolean;
  scaffoldProfiles: ScaffoldProfileMeta[];
  selectedConfigId: string;
  viewingPreset: boolean;
}) {
  return (
    <section className="lens-settings-section">
      <div className="lens-profile-basics-head">
        <div className="u-min-w-0">
          <h2 className="lens-settings-section-title">Profile</h2>
          <p className="lens-settings-section-hint">
            {creatingPreset
              ? "Create a reusable preset from this draft."
              : viewingPreset
                ? "Edit this saved preset without applying it to the current chat."
                : "Selecting a saved profile loads its configuration into the current profile."}
          </p>
        </div>
        <div style={{ gridColumn: 2, gridRow: 1 }}>
          <ProfilePresetSelect
            profiles={profiles}
            value={selectedConfigId}
            currentLabel={draft.name || "Current profile"}
            disabled={saving || loadingConfig}
            onChange={onLoadProfileConfiguration}
          />
        </div>
      </div>
      <div className="lens-profile-basics-actions">
        <IconAction
          icon={<Upload className="lens-settings-icon-action-glyph" />}
          disabled={loading || saving}
          onClick={onImportProfile}
        >
          Import
        </IconAction>
        <IconAction
          icon={<Copy className="lens-settings-icon-action-glyph" />}
          onClick={onCopyProfile}
        >
          <CopyWord copied={copiedProfile} before="Copy profile" />
        </IconAction>
        {viewingPreset ? (
          <IconAction
            icon={<RotateCcw className="lens-settings-icon-action-glyph" />}
            onClick={onReturnToCurrentProfile}
          >
            Current
          </IconAction>
        ) : null}
      </div>
      <div className="lens-settings-divide">
        <TextInputRow
          label="Profile name"
          value={draft.name}
          disabled={disabled}
          onChange={(name) => onPatchDraft({ name })}
        />
        <ProviderModelRows
          value={draft.provider}
          providerGroups={providerGroups}
          disabled={disabled}
          onChange={(provider) => onPatchDraft({ provider })}
        />
        <SelectRow
          label="API mode"
          hint="Default mode for new sends from this profile."
          value={normalizeStoredCallMode(draft.call_mode)}
          options={[
            { value: "call", label: "call" },
            { value: "stream", label: "stream" },
          ]}
          disabled={disabled}
          onChange={(call_mode) =>
            onPatchDraft({ call_mode: call_mode as StoredCallMode })
          }
        />
        <SelectRow
          label="Scaffold profile"
          hint="Saved scaffold bundle used by this agent profile."
          value={normalizeScaffoldProfileId(draft.scaffold_profile_id)}
          disabled={disabled || scaffoldProfiles.length === 0}
          options={
            scaffoldProfiles.length === 0
              ? [{ value: "default", label: "Default scaffolds" }]
              : scaffoldProfiles.map((profile) => ({
                  value: profile.id,
                  label: formatScaffoldProfileName(profile),
                }))
          }
          onChange={onChangeScaffoldProfile}
        />
      </div>
    </section>
  );
}
