import { CopyWord } from "@/ui/design/motion/CopyWords";
import { useState } from "react";
import { createPortal } from "react-dom";
import { DEFAULT_APPEARANCE, exportAppearanceSettings, normalizeAppearanceSettings } from "@/lib/appearance";
import { DEFAULT_THEME_ID } from "@/lib/themingStore";
import { fireUserAction } from "@/stores/userActions";
import { setOpeningSound } from "@/ui/workbench/surfaces/openingSound";
import { ConfirmDialog, PromptDialog } from "@/ui/design/patterns";
import { RowButton, SettingLine } from "@/ui/design/patterns/settingRows";
import { GraphicsGroup } from "../GraphicsGroup";
import { ThemeViewsRow } from "../ThemeViewsRow";
import type { Look } from "./look";
import { Swatch } from "./LookLayers";
import { RadioSet, Switch } from "./RadioSet";

/** So many are in sight at once; the rest comes with a press. */
const FEW = 6;

function OtherLooks({ look }: { look: Look }) {
  const [all, setAll] = useState(false);
  const { others, other } = look;
  if (!others.length) return <p className="lens-look-none">None yet. Bring one in, or put a theme into your folder.</p>;
  const shown = all ? others : others.filter((entry, at) => at < FEW || entry === other);
  return <>
    <RadioSet className="lens-look-others" itemClass="lens-look-colour" label="Other looks" value={other?.id ?? null} testid="preset"
      items={shown.map((entry) => ({ value: entry.id, label: entry.name, swatches: (entry.swatches ?? []).slice(0, 3) }))}
      onChange={(id) => { const entry = others.find((one) => one.id === id); if (entry) look.wear(entry); }}
      draw={({ label, swatches }) => <>{swatches.length ? <Swatch colours={swatches} /> : null}<span>{label}</span></>} />
    {shown.length < others.length ? <RowButton kind="quiet" onClick={() => setAll(true)}>Show all {others.length}</RowButton> : null}
  </>;
}

export function MorePanel({ look }: { look: Look }) {
  const { loader, appearance, replaceAppearance } = look;
  const [copied, setCopied] = useState(false), [asking, setAsking] = useState<"look" | "reset" | null>(null), [wrong, setWrong] = useState<string | null>(null);
  const copy = () => fireUserAction(async () => {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
    await navigator.clipboard.writeText(exportAppearanceSettings(appearance));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  }, { action: "copy-theme", area: "settings.appearance", message: "Could not copy theme." });
  const bringIn = (said: string) => {
    try {
      if (said.trim()) replaceAppearance(normalizeAppearanceSettings(JSON.parse(said)));
      setAsking(null);
    } catch { setWrong("That is not a look from Lens."); }
  };
  return <>
    <section data-settings-row="custom-themes">
      <h3>Other themes and looks</h3>
      <OtherLooks look={look} />
      <div className="lens-row-actions">
        <RowButton kind="quiet" data-settings-row="import-theme" onClick={() => { setWrong(null); setAsking("look"); }}>Bring in</RowButton>
        <RowButton kind="quiet" data-settings-row="copy-theme" onClick={copy}><CopyWord copied={copied} before="Copy mine" /></RowButton>
        <RowButton kind="quiet" data-settings-row="themes-folder" title="Put your own themes, colours, fonts and styles here" onClick={loader.openFolder}>My folder</RowButton>
        <RowButton kind="quiet" onClick={() => void loader.reload()}>Look again</RowButton>
      </div>
      {loader.error ? <p className="lens-rows-after" role="alert" data-tone="bad">{loader.error}</p> : null}
      <ThemeViewsRow onAllow={(asked) => void loader.allowViews(asked)} />
    </section>
    {loader.snippets.length ? <section>
      <h3>Styles from your folder</h3>
      {loader.snippets.map(({ id, name }) => (
        <SettingLine key={id} label={name}><Switch label={name} value={loader.enabledSnippets.includes(id)} onChange={(on) => loader.toggleSnippet(id, on)} /></SettingLine>
      ))}
    </section> : null}
    <GraphicsGroup />
    <div className="lens-row-actions"><RowButton kind="quiet" data-testid="appearance-reset" data-settings-row="reset-appearance" onClick={() => setAsking("reset")}>Set everything back</RowButton></div>
    {createPortal(<>
      <PromptDialog open={asking === "look"} title="Bring in a look" description="Paste a look that somebody copied from Lens." confirmLabel="Bring in" multiline error={wrong} onSubmit={bringIn} onCancel={() => setAsking(null)} />
      <ConfirmDialog open={asking === "reset"} title="Set everything back?" description="Theme, colours, text, chat and movement go back to how Lens came. Your own themes and fonts stay in your folder."
      confirmLabel="Set back" onCancel={() => setAsking(null)} onConfirm={() => {
        setAsking(null);
        loader.selectTheme(DEFAULT_THEME_ID);
        loader.selectPalette(null);
        replaceAppearance(DEFAULT_APPEARANCE);
        setOpeningSound(true);
      }} />
    </>, document.body)}
  </>;
}
