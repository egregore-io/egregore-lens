import { ChevronDown } from "lucide-react";
import type { ProfileMeta } from "@/ports";
import { Select } from "@/ui/design/primitives";

export function ProfilePresetSelect({
  profiles,
  value,
  currentLabel,
  disabled,
  onChange,
}: {
  profiles: ProfileMeta[];
  value: string;
  currentLabel?: string;
  disabled?: boolean;
  onChange: (profileId: string) => void;
}) {
  const selected = profiles.find((profile) => profile.id === value);
  const fallbackLabel = currentLabel || "Current profile";
  const currentOptionLabel = `Current: ${fallbackLabel}`;
  return (
    <label className="lens-settings-profile-select-wrapper">
      <span className="lens-settings-profile-badge">Ag</span>
      <Select
        value={value}
        disabled={disabled || profiles.length === 0}
        onChange={(event) => onChange(event.target.value)}
        title={
          selected
            ? `Load profile: ${selected.name}`
            : `Current config: ${fallbackLabel}`
        }
        className="lens-settings-select-padded"
      >
        {profiles.length === 0 ? (
          <option value="">{currentOptionLabel}</option>
        ) : (
          <>
            <option value="">{currentOptionLabel}</option>
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </>
        )}
      </Select>
      <ChevronDown className="lens-settings-select-caret" />
    </label>
  );
}
