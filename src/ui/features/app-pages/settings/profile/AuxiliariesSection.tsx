import { Bot, Eye } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { OverseerProfileMeta } from "@/ports";
import { SelectRow, SettingRow, ToggleRow } from "../controls";
import {
  formatOverseerProfileName,
  formatOverseerProfileSummary,
} from "./utils";

export function AuxiliariesSection({
  activeOverseerProfileId,
  contextPagerEnabled,
  disabled,
  onContextPagerChange,
  onLoadOverseerProfile,
  onOpenAuxiliaryProfiles,
  onPeerAuxiliariesChange,
  onOverseerChange,
  overseerEnabled,
  overseerProfiles,
  peerAuxiliariesEnabled,
  selectedOverseerProfile,
}: {
  activeOverseerProfileId: string | null;
  contextPagerEnabled: boolean;
  disabled?: boolean;
  onContextPagerChange: (enabled: boolean) => void;
  onLoadOverseerProfile: (profileId: string) => void;
  onOpenAuxiliaryProfiles: () => void;
  onPeerAuxiliariesChange: (enabled: boolean) => void;
  onOverseerChange: (enabled: boolean) => void;
  overseerEnabled: boolean;
  overseerProfiles: OverseerProfileMeta[];
  peerAuxiliariesEnabled: boolean;
  selectedOverseerProfile?: OverseerProfileMeta;
}) {
  return (
    <section className="lens-settings-section">
      <div className="lens-settings-section-head">
        <h2 className="lens-settings-section-title">Auxiliaries</h2>
        <p className="lens-settings-section-hint">
          Egregore-native auxiliary runtimes with their own model surface,
          wake policy, and private scaffolds.
        </p>
      </div>
      <div className="lens-settings-divide">
        <ToggleRow
          label="Enable auxiliaries"
          hint="Allow this profile to mount auxiliary runtimes."
          checked={peerAuxiliariesEnabled}
          disabled={disabled}
          onChange={onPeerAuxiliariesChange}
        />
      </div>
      {peerAuxiliariesEnabled && (
        <div className="lens-profile-aux-body">
          <div className="lens-profile-aux-inner">

            <div className="lens-profile-overseer-head">
              <div className="lens-profile-overseer-icon">
                <Bot className="lens-profile-overseer-icon-glyph" />
              </div>
              <div className="u-min-w-0 u-flex-1">
                <div className="lens-profile-overseer-title-row">
                  <h3 className="lens-settings-section-title">Context Pager</h3>
                  <span
                    className="lens-profile-overseer-badge"
                    data-enabled={contextPagerEnabled ? "true" : "false"}
                  >
                    {contextPagerEnabled ? "enabled" : "disabled"}
                  </span>
                </div>
                <p className="lens-profile-overseer-desc">
                  Pager lane that wakes on context pressure and injects compact
                  internal notes back into the worker transcript.
                </p>
              </div>
            </div>
            <div className="lens-settings-divide">
              <ToggleRow
                label="Enable Context Pager"
                hint="Mount the built-in pager lane for this profile."
                checked={contextPagerEnabled}
                disabled={disabled}
                onChange={onContextPagerChange}
              />
            </div>
            <div className="lens-profile-overseer-head">
              <div className="lens-profile-overseer-icon">
                <Eye className="lens-profile-overseer-icon-glyph" />
              </div>
              <div className="u-min-w-0 u-flex-1">
                <div className="lens-profile-overseer-title-row">
                  <h3 className="lens-settings-section-title">Overseer</h3>
                  <span
                    className="lens-profile-overseer-badge"
                    data-enabled={overseerEnabled ? "true" : "false"}
                  >
                    {overseerEnabled ? "enabled" : "disabled"}
                  </span>
                </div>
                <p className="lens-profile-overseer-desc">
                  Forethought runtime for active work. It wakes on tool cadence,
                  reviews the current branch, and can inject notes, goals,
                  replies, notifications, blocks, or scaffold mutations.
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="u-shrink-0"
                onClick={onOpenAuxiliaryProfiles}
              >
                Manage
              </Button>
            </div>
            <div className="lens-settings-divide">
              <ToggleRow
                label="Enable Overseer"
                hint="Mount one root overseer that can watch active branches."
                checked={overseerEnabled}
                disabled={disabled}
                onChange={onOverseerChange}
              />
              {overseerEnabled && (
                <>
                  <SelectRow
                    label="Overseer profile"
                    hint={
                      selectedOverseerProfile
                        ? formatOverseerProfileSummary(selectedOverseerProfile)
                        : "Choose a saved auxiliary profile to copy into this chat."
                    }
                    value={activeOverseerProfileId ?? ""}
                    options={[
                      { value: "", label: "Current custom" },
                      ...overseerProfiles.map((profile) => ({
                        value: profile.id,
                        label: formatOverseerProfileName(profile),
                      })),
                    ]}
                    disabled={disabled || overseerProfiles.length === 0}
                    onChange={onLoadOverseerProfile}
                  />
                  <SettingRow
                    label="Auxiliary profile editor"
                    hint="Edit model surface, wake cadence, system message, and private scaffolds in the auxiliary profile page."
                  >
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={onOpenAuxiliaryProfiles}
                    >
                      Open profiles
                    </Button>
                  </SettingRow>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
