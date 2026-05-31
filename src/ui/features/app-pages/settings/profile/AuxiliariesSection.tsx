import { Eye } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { OverseerProfileMeta } from "@/ports";
import { SelectRow, SettingRow, ToggleRow } from "../controls";
import {
  formatOverseerProfileName,
  formatOverseerProfileSummary,
} from "./utils";

export function AuxiliariesSection({
  activeOverseerProfileId,
  disabled,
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
  disabled?: boolean;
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
    <section className="overflow-hidden rounded-lg border bg-card">
      <div className="border-b px-4 py-3">
        <h2 className="text-sm font-medium">Auxiliaries</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Egregore-native auxiliary runtimes with their own model surface,
          wake policy, and private scaffolds.
        </p>
      </div>
      <div className="divide-y">
        <ToggleRow
          label="Enable auxiliaries"
          hint="Allow this profile to mount auxiliary runtimes."
          checked={peerAuxiliariesEnabled}
          disabled={disabled}
          onChange={onPeerAuxiliariesChange}
        />
      </div>
      {peerAuxiliariesEnabled && (
        <div className="border-t px-4 py-4">
          <div className="overflow-hidden rounded-lg border bg-background/40">
            <div className="flex items-start gap-3 border-b px-4 py-3">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground">
                <Eye className="size-6" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-medium">Overseer</h3>
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                      overseerEnabled
                        ? "bg-[var(--lens-accent)]/15 text-[var(--lens-accent)]"
                        : "bg-secondary text-muted-foreground"
                    }`}
                  >
                    {overseerEnabled ? "enabled" : "disabled"}
                  </span>
                </div>
                <p className="mt-1 max-w-[36rem] text-sm text-muted-foreground">
                  Forethought runtime for active work. It wakes on tool cadence,
                  reviews the current branch, and can inject notes, goals,
                  replies, notifications, blocks, or scaffold mutations.
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="shrink-0"
                onClick={onOpenAuxiliaryProfiles}
              >
                Manage
              </Button>
            </div>
            <div className="divide-y">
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
