import { ChevronDown } from "lucide-react";
import type { ProfileMeta } from "@/ports";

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
    <label className="relative flex h-9 w-full min-w-0 items-center">
      <span className="pointer-events-none absolute left-3 flex size-5 items-center justify-center rounded-md bg-background text-[10px] font-semibold text-[var(--lens-accent)]">
        Ag
      </span>
      <select
        value={value}
        disabled={disabled || profiles.length === 0}
        onChange={(event) => onChange(event.target.value)}
        title={
          selected
            ? `Load profile: ${selected.name}`
            : `Current config: ${fallbackLabel}`
        }
        className="h-9 w-full appearance-none rounded-lg border bg-secondary px-10 pr-9 text-sm outline-none focus:border-ring disabled:opacity-60"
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
      </select>
      <ChevronDown className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
    </label>
  );
}
