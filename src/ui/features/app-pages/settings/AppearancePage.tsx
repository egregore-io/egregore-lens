import { useCallback, useEffect, useRef, useState } from "react";
import { RowButton, SettingsLookContext } from "@/ui/design/patterns/settingRows";
import { Eye } from "lucide-react";
import { PhoneSign } from "@/ui/design/patterns/phone";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { usePhonePageName } from "@/ui/workbench/frame/PhonePage";
import { Picture } from "@/ui/theme-views/Picture";
import { LookFigure } from "./appearance/LookFigure";
import { LookLayers } from "./appearance/LookLayers";
import { LookPreview, usePreview } from "./appearance/LookPreview";
import { useLook } from "./appearance/look";
import { MorePanel } from "./appearance/MorePanel";
import { MovementPanel } from "./appearance/MovementPanel";
import { OwnColoursPanel } from "./appearance/OwnColoursPanel";
import { SidePanel, type PanelName } from "./appearance/SidePanel";
import { TextPanel } from "./appearance/TextPanel";
import type { NativeSettingsRenderProps } from "./nativeSettingsTypes";
import "./appearance/appearance.css";
import "./appearance/preview.css";

/** The section of Settings that each panel holds. What stands on the page itself has none. */
const PANEL_OF: Readonly<Record<string, PanelName>> = { typography: "text", colors: "own", movement: "movement", advanced: "more" };
const PANELS = { text: TextPanel, own: OwnColoursPanel, movement: MovementPanel, more: MorePanel };
/** Its rows say their own words, and their controls are the quiet ones in every theme. */
const ROWS = { rows: {} };

/** The chosen look fills the page. Its layers are chosen on it; everything finer opens at the side. */
export function AppearancePage({ sectionId, focusSeq, onSectionChange }: NativeSettingsRenderProps = {}) {
  const look = useLook();
  const { reload } = look.loader;
  useEffect(() => { void reload(); }, [reload]);
  const [panel, setPanel] = useState<PanelName | null>(null);
  const { state: preview, change, leaving, leave } = usePreview();
  const opener = useRef<HTMLElement | null>(null), page = useRef<HTMLDivElement>(null), dock = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement | null>(null);
  // A search, a link or the last visit names a section.
  useEffect(() => setPanel(PANEL_OF[sectionId ?? ""] ?? null), [sectionId, focusSeq]);

  const closePanel = useCallback(() => {
    setPanel(null);
    onSectionChange?.("themes");
    const back = opener.current?.isConnected ? opener.current : dock.current?.querySelector<HTMLElement>("[aria-expanded=true]");
    opener.current = null;
    back?.focus({ preventScroll: true });
  }, [onSectionChange]);
  const openPanel = (next: PanelName, from: HTMLElement) => {
    if (next === panel) return closePanel();
    opener.current = from;
    setPanel(next);
  };

  const Panel = panel ? PANELS[panel] : null;
  const phone = usePhoneLayout();
  usePhonePageName(phone ? "Appearance" : null);
  const seePreview = () => (preview === "closed" ? change("open") : leave());
  return (
    <SettingsLookContext.Provider value={ROWS}>
      <div className="lens-look" data-look={look.chosen?.id} data-side={look.side}>
        <div className="lens-look-around" data-preview={preview}>
          <div className="lens-look-main">
            <div className="lens-look-page" ref={page} data-phone-scroll={phone ? "" : undefined}>
              <div className="lens-look-room">
                <div className="lens-look-ground" aria-hidden="true"><Picture kind="backdrop" name="start"><LookFigure inks={look.inks} className="lens-look-figure" /></Picture></div>
                {phone ? <PhoneTitle title={look.name} line={look.told}
                  signs={<PhoneSign bare label="Preview" lit={preview !== "closed"} data-settings-row="live-preview" data-testid="appearance-preview-open" onClick={(event) => { button.current = event.currentTarget; seePreview(); }}><Eye aria-hidden="true" /></PhoneSign>} />
                : <header>
                  <small>Appearance</small>
                  <h1 data-testid="appearance-name">{look.name}</h1>
                  <p>{look.told}</p>
                  <RowButton ref={button} kind="key" data-settings-row="live-preview" data-testid="appearance-preview-open" aria-expanded={preview !== "closed"} onClick={seePreview}>Preview</RowButton>
                </header>}
                <div className="lens-look-dock" ref={dock} data-covered={panel ? "" : undefined}><LookLayers look={look} open={panel} onOpen={openPanel} /></div>
              </div>
            </div>
            {panel && Panel ? <SidePanel name={panel} onClose={closePanel}><Panel look={look} /></SidePanel> : null}
          </div>
          {preview === "closed" ? null : <LookPreview look={look} state={preview} leaving={leaving} onState={change} onLeave={leave} button={button} page={page} dock={dock} />}
        </div>
      </div>
    </SettingsLookContext.Provider>
  );
}
