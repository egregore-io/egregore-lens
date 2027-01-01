import { useEffect, useState, type CSSProperties } from "react";
import { Plus } from "lucide-react";
import type { ThemeMode, SurfaceFinish } from "@/lib/appearance";
import { SHIPPED_VIEWS } from "@/themes/views";
import type { View } from "@/ui/theme-views/lens";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { RowButton } from "@/ui/design/patterns/settingRows";
import { LookFigure } from "./LookFigure";
import { LINEUP, MODES, shortName, SURFACES, type Look } from "./look";
import { RadioSet } from "./RadioSet";
import type { PanelName } from "./SidePanel";

/** The pictures of a theme that comes with Lens, whichever one is on. */
function usePictureOf(id: string): View | null {
  const [drawn, setDrawn] = useState<{ id: string; view: View } | null>(null);
  useEffect(() => {
    let wanted = true;
    void SHIPPED_VIEWS[id]?.picture?.().then((view) => { if (wanted) setDrawn({ id, view }); }, () => {});
    return () => { wanted = false; };
  }, [id]);
  return drawn?.id === id ? drawn.view : null;
}

function TilePicture({ id, inks }: { id: string; inks: Look["inks"] }) {
  const Drawn = usePictureOf(id);
  if (Drawn) return <span className="lens-theme-screen-picture"><Drawn kind="backdrop" name="start" calm /></span>;
  if (id === "obsidian-void") return <span className="lens-look-letters">Aa</span>;
  return SHIPPED_VIEWS[id]?.picture ? null : <LookFigure inks={inks} card />;
}

const TILES = LINEUP.map((entry) => ({ value: entry.id, label: shortName(entry), testid: `identity-${entry.id.replace("obsidian-", "")}` }));
export const wearById = (look: Look, id: string) => { const entry = LINEUP.find((one) => one.id === id); if (entry) look.wear(entry); };
const swatch = (colours: readonly string[]) => ({ "--a": colours[0], "--b": colours[1] ?? colours[0], "--c": colours[2] ?? colours[1] ?? colours[0] }) as CSSProperties;
export const Swatch = ({ colours }: { colours: readonly string[] }) => <i className="lens-look-swatch" style={swatch(colours)} aria-hidden="true" />;
/** So many colours show on the phone before the others are asked for. */
const FIRST_COLOURS = 4;
const ANY_COLOURS = ["#e05a6b", "#58b98a", "#5b8def"]; // lens-style-allow: stands for any colours

/** The layers of the look. Each is chosen by itself and leaves the others as they are. */
export function LookLayers({ look, open, onOpen }: { look: Look; open: PanelName | null; onOpen: (panel: PanelName, from: HTMLElement) => void }) {
  const { appearance, updateAppearance, loader } = look;
  const phone = usePhoneLayout();
  const [allColours, setAllColours] = useState(false);
  const cut = phone && !allColours && look.palettes.length > FIRST_COLOURS + 1;
  const palettes = cut ? look.palettes.filter(({ value }, at) => at < FIRST_COLOURS || value === loader.activePalette) : look.palettes;
  return <>
    <div className="lens-look-layer" data-settings-row="themes" data-layer="theme">
      <b>Theme</b>
      <div className="lens-look-tiles">
        <RadioSet className="lens-look-set" itemClass="lens-look-tile" label="Theme" items={TILES} value={look.other ? null : look.chosen?.id ?? null}
          onChange={(id) => wearById(look, id)} draw={({ value, label }) => <><i data-by-day={value !== look.chosen?.id && LINEUP.some(({ id, side }) => id === value && side === "light") ? "" : undefined}><TilePicture id={value} inks={look.inks} /></i>{label}</>} />
        <button type="button" className="lens-look-tile" data-testid="identity-picker" aria-label="More themes" aria-expanded={open === "more"} data-chosen={look.other ? true : undefined}
          onClick={(event) => onOpen("more", event.currentTarget)}><i><span className="lens-look-plus"><Plus aria-hidden="true" /></span></i>More</button>
      </div>
    </div>
    <div className="lens-look-rest">
      <div className="lens-look-layer" data-settings-row="mode">
        <b>Light or dark</b>
        <RadioSet<ThemeMode, (typeof MODES)[number]> label="Light or dark" items={MODES} value={appearance.themeMode} testid="appearance-theme" onChange={(themeMode) => updateAppearance({ themeMode })} />
      </div>
      <div className="lens-look-layer" data-settings-row="surface-finish">
        <b>Surface</b>
        <RadioSet<SurfaceFinish, (typeof SURFACES)[number]> label="Surface" items={SURFACES} value={appearance.surface} testid="appearance-surface" onChange={(surface) => updateAppearance({ surface })} />
      </div>
      <div className="lens-look-layer" data-layer="colours" data-settings-row="palette">
        <b>Colours</b>
        <div className="lens-look-colours">
          <RadioSet className="lens-look-set" itemClass="lens-look-colour" label="Colours" items={palettes} value={loader.activePalette ?? ""} testid="palette"
            onChange={(id) => loader.selectPalette(id || null)} draw={({ label, swatches }) => <><Swatch colours={swatches} /><span>{label}</span></>} />
          <button type="button" className="lens-look-colour" data-testid="palette-own" aria-expanded={open === "own"} data-chosen={look.hasOwn || undefined}
            onClick={(event) => onOpen("own", event.currentTarget)}><Swatch colours={ANY_COLOURS} /><span>Your own</span></button>
        </div>
        {cut && <button type="button" className="lens-phone-all" onClick={() => setAllColours(true)}>Show all {look.palettes.length}</button>}
      </div>
    </div>
    <div className="lens-look-tools">
      {([["text", "Text and chat"], ["movement", "Movement"], ["more", "More"]] as const).map(([panel, label]) => (
        <RowButton key={panel} data-testid={`appearance-open-${panel}`} aria-expanded={open === panel} onClick={(event) => onOpen(panel, event.currentTarget)}>{label}</RowButton>
      ))}
    </div>
  </>;
}
