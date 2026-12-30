import { useEffect, useState } from "react";
import { DEFAULT_APPEARANCE, ownLook, resolvedColorKnobs } from "@/lib/appearance";
import { WHOLE } from "@/lib/theme/mixed";
import { useWornValue } from "@/lib/theme/wornLook";
import { Input } from "@/ui/design/primitives/controls";
import { NumberField, RowButton, SettingLine } from "@/ui/design/patterns/settingRows";
import { NO_OWN_COLOURS, type Look } from "./look";
import { Switch } from "./RadioSet";

/** One colour of the person. Until there is one it says so, and shows the colour of the look. */
function OwnColour({ label, mine, now, testid, onChange }: { label: string; mine: string | null; now: string; testid?: string; onChange: (colour: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => setDraft(null), [mine]);
  return (
    <span className="lens-row-colour" data-unset={mine ? undefined : ""}>
      <label style={{ background: now }}><input type="color" value={now} aria-label={`${label}, choose a colour`} onChange={(event) => onChange(event.target.value)} /></label>
      <Input bare value={draft ?? mine?.toUpperCase() ?? ""} placeholder="From the look" maxLength={7} aria-label={`${label}, colour code`} data-testid={testid}
        onChange={(event) => {
          setDraft(event.target.value.toUpperCase());
          if (/^#[0-9a-f]{6}$/i.test(event.target.value)) onChange(event.target.value.toLowerCase());
        }}
        onBlur={() => setDraft(null)} />
    </span>
  );
}

const COLOURS = [
  { knob: "accent", of: "accent", label: "Highlights", testid: "appearance-accent-hex" },
  { knob: "background", of: "ground", label: "Background", testid: undefined },
  { knob: "foreground", of: "ink", label: "Words", testid: undefined },
] as const;

export function OwnColoursPanel({ look: { appearance, updateAppearance, side, hasOwn } }: { look: Look }) {
  const own = ownLook(appearance), plain = resolvedColorKnobs({ ...appearance, accent: DEFAULT_APPEARANCE.accent, background: DEFAULT_APPEARANCE.background, foreground: DEFAULT_APPEARANCE.foreground });
  const worn = { accent: useWornValue(WHOLE.accent, side, appearance.surface), background: useWornValue(WHOLE.ground, side, appearance.surface), foreground: useWornValue(WHOLE.ink, side, appearance.surface) };
  return <>
    {COLOURS.map(({ knob, of, label, testid }) => {
      const seen = worn[knob];
      return (
        <SettingLine key={knob} label={label} rowId={knob}>
          <OwnColour label={label} mine={own[of]} now={own[of] ?? (seen && /^#[0-9a-f]{6}$/i.test(seen) ? seen : plain[knob])} testid={testid} onChange={(colour) => updateAppearance({ [knob]: colour })} />
        </SettingLine>
      );
    })}
    <SettingLine label="Contrast" rowId="contrast">
      <NumberField label="Contrast" value={resolvedColorKnobs(appearance).contrast} min={0} max={100} step={5} onChange={(contrast) => updateAppearance({ contrast })} />
    </SettingLine>
    <SettingLine label="See-through sidebar" rowId="translucent-sidebar">
      <Switch label="See-through sidebar" value={appearance.translucentSidebar} testid="appearance-translucent-toggle" onChange={(translucentSidebar) => updateAppearance({ translucentSidebar })} />
    </SettingLine>
    <div className="lens-row-actions"><RowButton kind="quiet" data-testid="appearance-own-reset" disabled={!hasOwn} onClick={() => updateAppearance(NO_OWN_COLOURS)}>Back to the look</RowButton></div>
  </>;
}
