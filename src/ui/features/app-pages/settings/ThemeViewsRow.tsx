import { RowButton } from "@/ui/design/patterns/settingRows";
import { SettingRow } from "./controls";
import { useLookSays } from "@/lib/theme/wornLook";
import { useThemeViews, type ThemeViews } from "@/ui/theme-views/themeViews";

/** Asks once before a theme from somebody else draws parts of Lens, and tells what it could not draw. */
export function ThemeViewsRow({ onAllow }: { onAllow: (asked: NonNullable<ThemeViews["asks"]>) => void }) {
  const { asks, faults } = useThemeViews();
  const says = useLookSays();
  return <>
    {asks ? (
      <SettingRow label={`${asks.name} wants to draw parts of Lens itself`} hint="Its files can contain code, like a plugin. Allow it only if you trust where it comes from.">
        <RowButton onClick={() => onAllow(asks)}>Allow</RowButton>
      </SettingRow>
    ) : null}
    {says.map((what) => <SettingRow key={what} label="Something in the theme is not right" hint={what}>{null}</SettingRow>)}
    {faults.map((fault) => <SettingRow key={fault} label="Lens draws this part itself" hint={fault}>{null}</SettingRow>)}
  </>;
}
