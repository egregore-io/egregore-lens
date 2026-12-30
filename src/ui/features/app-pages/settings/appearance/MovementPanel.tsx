import { useState } from "react";
import { replayOpening } from "@/ui/workbench/surfaces/firstChatIntro";
import { openingSoundOn, setOpeningSound } from "@/ui/workbench/surfaces/openingSound";
import { useReducedMotion } from "@/ui/design/utils/reducedMotion";
import { RowButton, SettingLine } from "@/ui/design/patterns/settingRows";
import type { Look } from "./look";
import { Switch } from "./RadioSet";

/** What moves in Lens, and what is heard when it opens. The computer's wish for less motion comes first. */
export function MovementPanel({ look: { appearance, updateAppearance } }: { look: Look }) {
  const reduced = useReducedMotion();
  const [sound, setSound] = useState(openingSoundOn);
  return <>
    <SettingLine label="Living pictures" rowId="moving-backgrounds">
      <Switch label="Living pictures" value={appearance.movingBackgrounds} onChange={(movingBackgrounds) => updateAppearance({ movingBackgrounds })} />
    </SettingLine>
    <SettingLine label="Opening" rowId="opening-animation">
      <RowButton kind="quiet" aria-label="Play the opening" disabled={reduced} onClick={() => replayOpening()}>Play it</RowButton>
      <Switch label="Opening" value={appearance.openingAnimation} onChange={(openingAnimation) => updateAppearance({ openingAnimation })} />
    </SettingLine>
    <SettingLine label="Its sound" rowId="sound-when-lens-opens">
      <Switch label="Sound of the opening" value={sound} disabled={reduced || !appearance.openingAnimation} onChange={(on) => { setOpeningSound(on); setSound(on); }} />
    </SettingLine>
    {reduced ? <p className="lens-rows-after">Your computer asks for less motion, so nothing moves now.</p> : null}
  </>;
}
