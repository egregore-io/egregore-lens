import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  Search,
  ChevronDown,
  Copy,
  Laptop,
  Moon,
  Play,
  RotateCcw,
  Sun,
  Upload,
} from "lucide-react";
import {
  DEFAULT_APPEARANCE,
  exportAppearanceSettings,
  normalizeAppearanceSettings,
  normalizePresetKnobs,
  resolvedColorKnobs,
  type AppearanceKnobs,
  type AppearanceSettings,
  type DensityMode,
  type SurfaceFinish,
  type ThemeMode,
} from "@/lib/appearance";
import type { ThemePresetMeta } from "@/runtime";
import { replayOpening } from "@/ui/workbench/surfaces/firstChatIntro";
import { openingSoundOn, setOpeningSound } from "@/ui/workbench/surfaces/openingSound";
import { useChatVersionsOffered } from "@/ui/features/chat/versions/chatVersion";
import { ChatDetailChoice } from "./ChatDetailChoice";
import { GraphicsGroup } from "./GraphicsGroup";
import { PlainPreview } from "./PlainPreview";
import { ThemeScreen } from "./ThemeScreen";
import bundledThemes from "./bundledThemes.json";
import "./nativeSettings.css";
import { Button, Input, Select } from "@/ui/design/primitives";
import { ConfirmDialog, ModalDialog, PromptDialog } from "@/ui/design/patterns";
import { useSettings, useThemeLoader } from "@/stores/workbench/appChrome";
import { fireUserAction } from "@/stores/userActions";
import { useReducedMotion } from "@/ui/design/utils/reducedMotion";
import {
  ColourField, NumberField, OneOf, OnOff, RowButton, RowGroup, RowTabs, SettingLine, TextField, useSettingsLook,
} from "@/ui/design/patterns/settingRows";
import {
  ChoiceRow,
  FontSizeRow,
  IconAction,
  SettingRow,
  SliderRow,
  ToggleRow,
  settingsRowId,
  useRowWords,
} from "./controls";
import { ThemeViewsRow } from "./ThemeViewsRow";
import type { NativeSettingsRenderProps } from "./nativeSettingsTypes";

const THEME_OPTIONS: Array<{
  value: ThemeMode;
  label: string;
  Icon: typeof Sun;
}> = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
  { value: "system", label: "System", Icon: Laptop },
];

const UI_FONT_OPTIONS = [
  {
    // The spine default: selecting it compiles to zero font deltas, so a
    // config-dir theme's font choice can show through again.
    id: "default",
    label: "Google Sans",
    value: DEFAULT_APPEARANCE.uiFont,
  },
  {
    id: "inter",
    label: "Inter",
    value:
      'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  },
  {
    id: "system",
    label: "System",
    value:
      'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  },
  { id: "serif", label: "Serif", value: 'Georgia, "Times New Roman", serif' },
  {
    id: "mono",
    label: "Mono",
    value: 'ui-monospace, "JetBrains Mono", monospace',
  },
];

const CODE_FONT_OPTIONS = [
  {
    id: "sfmono",
    label: "SF Mono",
    value:
      '"SFMono-Medium", "JetBrains Mono", Menlo, Monaco, Consolas, monospace',
  },
  { id: "jetbrains", label: "JetBrains", value: '"JetBrains Mono", monospace' },
  {
    id: "mono",
    label: "Mono",
    value: "ui-monospace, Menlo, Monaco, Consolas, monospace",
  },
];

type PreviewTab = "workbench" | "components" | "chat" | "code";

const PREVIEW_TABS: Array<{ id: PreviewTab; label: string }> = [
  { id: "workbench", label: "Workbench" },
  { id: "components", label: "Components" },
  { id: "chat", label: "Chat" },
  { id: "code", label: "Code" },
];

const PLAIN_TABS: Partial<Record<PreviewTab, string>> = { workbench: "Overview", components: "Buttons" };

const UI_FONT_SIZE_PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: "Small", value: 14 },
  { label: "Default", value: 17 },
  { label: "Large", value: 20 },
];

const CHAT_WIDTH_PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: "Narrow", value: 42 },
  { label: "Balanced", value: 52 },
  { label: "Wide", value: 64 },
];

const APPEARANCE_PANELS = ["Layout", "Typography", "Colors"] as const;

function OpeningReplayRow() {
  const reduced = useReducedMotion();
  const [sound, setSound] = useState(openingSoundOn);
  const label = "Play the opening again";
  return <>
    <ToggleRow label="Sound when Lens opens" checked={sound} disabled={reduced}
      onChange={(on) => { setOpeningSound(on); setSound(on); }} />
    <SettingRow
      label={label}
      hint={reduced ? "Turn off reduced motion in your system settings to play the opening." : undefined}
    >
      <Button type="button" variant="outline" size="sm" aria-label={label}
        disabled={reduced} onClick={() => replayOpening()}>
        Play
      </Button>
    </SettingRow>
  </>;
}

/** What moves in Lens, and what is heard when it opens. The system's wish for less motion comes first. */
function MotionRows({ appearance, onChange }: { appearance: AppearanceSettings; onChange: (knobs: Partial<AppearanceSettings>) => void }) {
  const reduced = useReducedMotion();
  const [sound, setSound] = useState(openingSoundOn);
  return (
    <RowGroup title="Motion" after={reduced ? "Your computer asks for less motion, so nothing moves now." : undefined}>
      <SettingLine label="Opening animation" hint="When Lens starts." rowId="opening-animation" stacked>
        <OnOff label="Opening animation" value={appearance.openingAnimation} onChange={(openingAnimation) => onChange({ openingAnimation })} />
        <RowButton kind="quiet" aria-label="Play the opening again" disabled={reduced} onClick={() => replayOpening()}><Play aria-hidden="true" />Play it again</RowButton>
      </SettingLine>
      <SettingLine label="Sound when Lens opens" hint={appearance.openingAnimation ? undefined : "Only with the opening animation."} rowId="sound-when-lens-opens">
        <OnOff label="Sound of the opening" value={sound} disabled={reduced || !appearance.openingAnimation}
          onChange={(on) => { setOpeningSound(on); setSound(on); }} />
      </SettingLine>
      <SettingLine label="Moving backgrounds" hint="The drawings on new chat, Settings and Plugins." rowId="moving-backgrounds">
        <OnOff label="Moving backgrounds" value={appearance.movingBackgrounds} onChange={(movingBackgrounds) => onChange({ movingBackgrounds })} />
      </SettingLine>
    </RowGroup>
  );
}

export function AppearancePage({
  sectionId,
  focusSeq,
  onSectionChange,
}: NativeSettingsRenderProps = {}) {
  const { appearance, updateAppearance, replaceAppearance } = useSettings();
  const loader = useThemeLoader();
  const chatVersions = useChatVersionsOffered();
  useEffect(() => {
    void loader.reload();
    // reload identity is stable per runtime; run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [panel, setPanel] = useState("Layout");
  // C15 sections: a search hit or deep link selects the panel that holds it.
  useEffect(() => {
    const match = APPEARANCE_PANELS.find((name) => name.toLowerCase() === sectionId);
    if (match) setPanel(match);
  }, [sectionId, focusSeq]);
  const [copied, setCopied] = useState(false);
  const look = useSettingsLook();
  const [previewTab, setPreviewTab] = useState<PreviewTab>("workbench");
  // Beside the themes the whole of Lens is worth seeing, beside the rest a chat.
  useEffect(() => { if (look) setPreviewTab(sectionId === "themes" ? "workbench" : "chat"); }, [look, sectionId]);
  // Color rows display MODE-RESOLVED values (paper defaults in light) —
  // edits still write the raw knob, which then counts as explicitly touched.
  const colorKnobs = useMemo(
    () => resolvedColorKnobs(appearance),
    [appearance],
  );
  // What nobody changed comes from the theme, so the quiet rows show the theme's own colour.
  const themed = (knob: "accent" | "background" | "foreground", token: string) => {
    const own = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
    return look && appearance[knob] === DEFAULT_APPEARANCE[knob] && /^#[0-9a-f]{6}$/i.test(own) ? own : colorKnobs[knob];
  };

  const setThemeMode = (themeMode: ThemeMode) => {
    // Mode is a pure SIGNAL on the theming spine: foundations tokens.css
    // carries both mode palettes (`:root[data-theme=…]`) and untouched
    // knobs fall through to them, so light/dark/system need no knob
    // writes. The old chooser bulk-applied the paper/default preset here,
    // which destroyed user customizations on every switch and kept light
    // mode un-themable (it existed only as JS-written values).
    updateAppearance({ themeMode });
  };

  const copyTheme = () => {
    const text = exportAppearanceSettings(appearance);
    fireUserAction(
      async () => {
        if (!navigator.clipboard?.writeText) {
          throw new Error("Clipboard API unavailable");
        }
        await navigator.clipboard.writeText(text);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      },
      {
        action: "copy-theme",
        area: "settings.appearance",
        message: "Could not copy theme.",
      },
    );
  };

  const [resetting, setResetting] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const importTheme = () => {
    setImportError(null);
    setImportOpen(true);
  };

  const submitImportTheme = (raw: string) => {
    if (!raw.trim()) {
      setImportOpen(false);
      return;
    }
    try {
      replaceAppearance(normalizeAppearanceSettings(JSON.parse(raw)));
      setImportOpen(false);
      setImportError(null);
    } catch {
      setImportError(look ? "That is not a theme from Lens." : "That theme JSON could not be parsed.");
    }
  };

  const layoutRows = <>
    <ChoiceRow label="Mode" options={THEME_OPTIONS} value={appearance.themeMode} testidPrefix="appearance-theme" onChange={setThemeMode} />
    <ChoiceRow label="Surface finish" options={SURFACE_OPTIONS} value={appearance.surface} testidPrefix="appearance-surface"
      onChange={(surface) => updateAppearance({ surface })} />
    <ChoiceRow label="Density" options={DENSITY_OPTIONS} value={appearance.density} testidPrefix="appearance-density"
      onChange={(density) => updateAppearance({ density })} />
    {chatVersions ? (
      <ChatDetailChoice value={appearance.chatDetail} onChange={(chatDetail) => updateAppearance({ chatDetail })} />
    ) : null}
    <ToggleRow label="Show who sent messages beside the chat" checked={appearance.chatSenders} testid="appearance-chat-senders"
      onChange={(chatSenders) => updateAppearance({ chatSenders })} />
    <ToggleRow label="Translucent sidebar" checked={appearance.translucentSidebar} testid="appearance-translucent-toggle"
      onChange={(translucentSidebar) => updateAppearance({ translucentSidebar })} />
    <SliderRow label="Contrast" value={colorKnobs.contrast} min={0} max={100} step={5} onChange={(contrast) => updateAppearance({ contrast })} />
  </>;
  const textRows = <>
    <FontFamilyRow label="UI font" options={UI_FONT_OPTIONS} value={appearance.uiFont} onChange={(uiFont) => updateAppearance({ uiFont })} />
    <FontFamilyRow label="Code font" options={CODE_FONT_OPTIONS} value={appearance.codeFont} onChange={(codeFont) => updateAppearance({ codeFont })} />
    <SizeRows label="Font size" exactLabel="UI font size" presets={UI_FONT_SIZE_PRESETS} value={appearance.uiFontSize} min={14} max={24} unit="px"
      testidPrefix="appearance-font-size" onChange={(uiFontSize) => updateAppearance({ uiFontSize })} />
    <FontSizeRow label="Code font size" value={appearance.codeFontSize} min={6} max={96} suffix="px"
      onChange={(codeFontSize) => updateAppearance({ codeFontSize })} />
    <SizeRows label="Chat width presets" exactLabel="Chat width" presets={CHAT_WIDTH_PRESETS} value={appearance.chatWidth} min={40} max={72}
      testidPrefix="appearance-chat-width" onChange={(chatWidth) => updateAppearance({ chatWidth })} />
  </>;
  const colourRows = <>
    <ColorRow label="Accent" value={themed("accent", "--lens-accent")} testid="appearance-accent-hex" onChange={(accent) => updateAppearance({ accent })} />
    <ColorRow label="Background" value={themed("background", "--lens-bg-primary")} onChange={(background) => updateAppearance({ background })} />
    <ColorRow label="Foreground" value={themed("foreground", "--lens-text-primary")} onChange={(foreground) => updateAppearance({ foreground })} />
  </>;
  const preview = <PreviewHero appearance={appearance} tab={previewTab} onTab={setPreviewTab} activeThemeId={loader.activeThemeId ?? null} />;
  const ownThemes = <AdvancedThemes loader={loader} openRequest={sectionId === "advanced" ? (focusSeq ?? 0) : undefined} />;
  const themeActions = <>
    <IconAction icon={<Upload className="lens-settings-icon-action-glyph" />} rowId="import-theme" onClick={importTheme}>
      {look ? "Bring in" : "Import theme"}
    </IconAction>
    <IconAction icon={<Copy className="lens-settings-icon-action-glyph" />} rowId="copy-theme" onClick={copyTheme}>
      {copied ? "Copied" : look ? "Copy" : "Copy theme"}
    </IconAction>
  </>;
  

  return (
    <div>
      <PromptDialog
        open={importOpen}
        title={look ? "Bring in a theme" : "Import theme"}
        description={look ? "Paste a theme that somebody copied from Lens." : "Paste a Lens appearance theme JSON object."}
        confirmLabel={look ? "Bring in" : "Import"}
        multiline
        error={importError}
        onSubmit={submitImportTheme}
        onCancel={() => setImportOpen(false)}
      />
      {look ? (
        <div className="native-appearance">
          {sectionId === "layout" ? <><RowGroup>{layoutRows}</RowGroup><MotionRows appearance={appearance} onChange={updateAppearance} /><GraphicsGroup /></>
            : sectionId === "typography" ? <RowGroup>{textRows}</RowGroup>
              : sectionId === "colors" ? <RowGroup say="These come from the theme until you change them.">{colourRows}</RowGroup>
                : <ThemesCard loader={loader} appearance={appearance} onApplyKnobs={updateAppearance} actions={<>{themeActions}
                  <RowButton kind="quiet" data-testid="appearance-reset" data-settings-row="reset-appearance" onClick={() => setResetting(true)}><RotateCcw aria-hidden="true" />Reset</RowButton></>} />}
          {preview}
          {sectionId === "themes" || !sectionId ? ownThemes : null}
          <ConfirmDialog open={resetting} title="Reset the appearance?" description="Layout, text, colours and motion go back to how Lens came. The theme stays."
            confirmLabel="Reset" onCancel={() => setResetting(false)} onConfirm={() => {
              setResetting(false);
              replaceAppearance(DEFAULT_APPEARANCE);
              setOpeningSound(true);
            }} />
        </div>
      ) : <div className="lens-settings-stack native-appearance">
        <ThemesCard
          loader={loader}
          appearance={appearance}
          onApplyKnobs={updateAppearance}
        />
        <div className="native-theme-actions">
          {themeActions}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="appearance-reset"
            data-settings-row="reset-appearance"
            onClick={() => replaceAppearance(DEFAULT_APPEARANCE)}
          >
            <RotateCcw className="lens-settings-glyph-md" />
            Reset Appearance
          </Button>
        </div>
        <div className="native-settings-columns">
          <SettingsCard className="native-knobs">
            <div
              className="lens-settings-pvtabs"
              role="group"
              aria-label="Appearance controls"
            >
              {APPEARANCE_PANELS.map((name) => (
                <button
                  key={name}
                  type="button"
                  className="lens-settings-pvtab"
                  aria-pressed={panel === name}
                  data-active={panel === name}
                  onClick={() => {
                    setPanel(name);
                    onSectionChange?.(name.toLowerCase());
                  }}
                >
                  {name}
                </button>
              ))}
            </div>
            {panel === "Layout" && <div className="lens-settings-card-rows">{layoutRows}<OpeningReplayRow /></div>}
            {panel === "Typography" && (
              <>
                <div className="lens-settings-type-specimen">
                  <span className="lens-settings-type-aa">Aa</span>
                  <div className="lens-settings-type-names">
                    <span>{fontLabel(UI_FONT_OPTIONS, appearance.uiFont)}</span>
                    <span className="lens-settings-type-code-name">
                      {fontLabel(CODE_FONT_OPTIONS, appearance.codeFont)} · code
                    </span>
                  </div>
                </div>
                <div className="lens-settings-card-rows">{textRows}</div>
              </>
            )}
            {panel === "Colors" && <div className="lens-settings-colors-inline">{colourRows}</div>}
          </SettingsCard>
          {preview}
        </div>
        {ownThemes}
        <GraphicsGroup />
      </div>}
    </div>
  );
}

/** settings-final card: small-caps mono label row above the card body. */
function SettingsCard({
  label,
  labelExtra,
  span2,
  headExtra,
  className,
  children,
}: {
  label?: string;
  labelExtra?: ReactNode;
  span2?: boolean;
  headExtra?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={`lens-settings-card${className ? ` ${className}` : ""}`}
      data-span2={span2 ? "true" : "false"}
      data-settings-row={label ? settingsRowId(label) : undefined}
    >
      {label || headExtra ? (
        <div className="lens-settings-card-head">
          {label ? (
            <span className="lens-settings-card-label-row">
              <span className="lens-settings-card-label">{label}</span>
              {labelExtra}
            </span>
          ) : null}
          {headExtra}
        </div>
      ) : null}
      {children}
    </section>
  );
}

function fontLabel(
  options: Array<{ label: string; value: string }>,
  value: string,
): string {
  return options.find((option) => option.value === value)?.label ?? "Custom";
}

/**
 * Preview hero — Components / Chat / Code tabs rendered from the LIVE tokens
 * (var(--lens-…)), never from state-derived inline colors: what these panes
 * show is exactly what the cascade resolved (theme → appearance deltas →
 * snippets), which is the only honest preview on the theming spine.
 */
function PreviewHero({
  activeThemeId,
  appearance,
  tab,
  onTab,
}: {
  appearance: AppearanceSettings;
  activeThemeId: string | null;
  tab: PreviewTab;
  onTab: (tab: PreviewTab) => void;
}) {
  const look = useSettingsLook();
  const selected = [...BUNDLED_THEMES, ...BUNDLED_PICKER_PRESETS].find(
    (entry) => entryIsActive(entry, activeThemeId, appearance),
  );
  const picture = <>
      {tab === "workbench" &&
        (selected ? (
          <div
            data-testid="appearance-workbench-preview"
            data-surface={appearance.surface}
            data-density={appearance.density}
          >
            <ThemeScreen
              id={selected.id}
              swatches={selected.swatches ?? []}
              live
            />
          </div>
        ) : (
          <WorkbenchPreview appearance={appearance} />
        ))}
      {tab === "workbench" ? null : look ? <PlainPreview show={tab} appearance={appearance} /> : <>
        {tab === "components" && <ComponentsPreview />}
        {tab === "chat" && <ChatPreview appearance={appearance} />}
        {tab === "code" && <CodePreview appearance={appearance} />}
      </>}
  </>;
  if (look) return (
    <RowGroup title="Preview" rowId="live-preview" className="native-preview" data-tab={tab} action={
      <RowTabs small label="Preview" items={PREVIEW_TABS.map((entry) => ({ id: entry.id, label: PLAIN_TABS[entry.id] ?? entry.label }))} value={tab} onChange={onTab} />
    }>{picture}</RowGroup>
  );
  return (
    <SettingsCard
      className="native-live"
      label="Live preview"
      headExtra={
        <span className="lens-settings-card-note">
          {selected?.name ?? "Custom"}
        </span>
      }
    >
      {picture}
      <div className="lens-settings-pvtabs" role="tablist">
        {PREVIEW_TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            data-active={tab === entry.id ? "true" : "false"}
            data-testid={`appearance-preview-tab-${entry.id}`}
            className="lens-settings-pvtab"
            onClick={() => onTab(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>
    </SettingsCard>
  );
}

/** Miniature 3-plate workbench specimen (B-161): renders left rail, center
 *  chat, and right Brief inspector straight off the live --lens-* tokens so
 *  theme, Glass/Matte finish, Comfortable/Compact density, font size, and chat
 *  width update in real time. */
function WorkbenchPreview({ appearance }: { appearance: AppearanceSettings }) {
  const finishLabel = appearance.surface === "matte" ? "Matte" : "Glass";
  const densityLabel =
    appearance.density === "compact" ? "Compact" : "Comfortable";
  const scalePct = Math.round((appearance.uiFontSize / 17) * 100);
  const chatWidthPct = Math.max(
    56,
    Math.min(100, Math.round(((appearance.chatWidth - 40) / 32) * 44 + 56)),
  );
  return (
    <div
      className="lens-settings-pv-wb"
      data-testid="appearance-workbench-preview"
      data-surface={appearance.surface}
      data-density={appearance.density}
      style={{
        fontSize: `${Math.max(10, Math.round(appearance.uiFontSize * 0.72))}px`,
      }}
    >
      <div className="lens-settings-pv-wb-stage">
        <aside
          className="lens-settings-pv-wb-plate lens-settings-pv-wb-rail"
          aria-hidden="true"
        >
          <div className="lens-settings-pv-wb-rail-head">
            <span className="lens-settings-pv-wb-dot" />
            <span>egregore-lens</span>
          </div>
          <div className="lens-settings-pv-wb-rail-list">
            <div className="lens-settings-pv-wb-row">Projects</div>
            <div className="lens-settings-pv-wb-row is-active">
              Scout · idle
            </div>
            <div className="lens-settings-pv-wb-row">scribe · 2</div>
            <div className="lens-settings-pv-wb-row"># lens-redesign</div>
          </div>
          <div className="lens-settings-pv-wb-rail-foot">
            <span className="lens-settings-pv-wb-bar">
              <span style={{ width: "72%" }} />
            </span>
            <span className="lens-settings-pv-wb-bar">
              <span style={{ width: "38%" }} />
            </span>
          </div>
        </aside>
        <div
          className="lens-settings-pv-wb-plate lens-settings-pv-wb-center"
          aria-hidden="true"
        >
          <div className="lens-settings-pv-wb-head">
            <span>Scout</span>
            <span className="lens-settings-pv-wb-meta">
              {finishLabel} · {densityLabel} · {scalePct}%
            </span>
          </div>
          <div
            className="lens-settings-pv-wb-chat"
            style={{ width: `${chatWidthPct}%` }}
          >
            <div className="lens-settings-pv-wb-msg is-user">
              Check the 3-plate finish and row rhythm.
            </div>
            <div className="lens-settings-pv-wb-msg is-agent">
              Glass plates read with a top rim; Matte sits flat and solid.
              Compact tightens list spacing.
            </div>
            <div className="lens-settings-pv-wb-composer">
              <span>Message Scout…</span>
              <span className="lens-settings-pv-wb-send" />
            </div>
          </div>
        </div>
        <aside
          className="lens-settings-pv-wb-plate lens-settings-pv-wb-side"
          aria-hidden="true"
        >
          <div className="lens-settings-pv-wb-head">
            <span>Brief</span>
          </div>
          <div className="lens-settings-pv-wb-card">
            <span className="lens-settings-pv-wb-kicker">Context</span>
            <span className="lens-settings-pv-wb-meter">
              <span style={{ width: "62%" }} />
            </span>
          </div>
          <div className="lens-settings-pv-wb-card">
            <span className="lens-settings-pv-wb-kicker">Files</span>
            <span className="lens-settings-pv-wb-sub">AppearancePage.tsx</span>
          </div>
        </aside>
      </div>
    </div>
  );
}

function ComponentsPreview() {
  return (
    <div className="lens-settings-pv-components">
      <div className="lens-settings-pv-col">
        <div className="lens-settings-pv-rowline">
          <Button type="button" variant="primary" size="sm">
            Primary
          </Button>
          <Button type="button" variant="outline" size="sm">
            Outline
          </Button>
          <Button type="button" variant="ghost" size="sm">
            Ghost
          </Button>
          <span className="lens-settings-pv-model-chip">
            deepseek-v4 <span aria-hidden="true">▾</span>
          </span>
        </div>
        <div className="lens-settings-pv-rowline">
          <Input
            className="lens-settings-preview-input"
            placeholder="Filter…"
            readOnly
          />
          <Select
            className="lens-settings-preview-select"
            value="one"
            onChange={() => {}}
          >
            <option value="one">Dropdown</option>
          </Select>
          <span className="lens-settings-preview-row" data-active="true">
            Selected row
          </span>
        </div>
        <div className="lens-settings-pv-rowline lens-settings-pv-status">
          <span className="lens-settings-pv-state">
            <span
              className="lens-settings-pv-dot"
              data-tone="good"
              data-glow="true"
            />
            running
          </span>
          <span className="lens-settings-pv-state">
            <span className="lens-settings-pv-dot" data-tone="warning" />
            pending
          </span>
          <span className="lens-settings-pv-state">
            <span className="lens-settings-pv-dot" data-tone="danger" />
            error
          </span>
        </div>
        <div className="lens-settings-pv-context">
          CONTEXT
          <span className="lens-settings-pv-meter">
            {/* 66% is preview copy, not app state */}
            <span style={{ width: "66%" }} />
          </span>
          66%
        </div>
      </div>
      <div className="lens-settings-pv-col">
        <span className="lens-settings-pv-mini-label">Tool chips</span>
        <div className="lens-settings-pv-chips">
          <span className="lens-settings-pv-chip">
            <span className="lens-settings-pv-chip-glyph">⌗</span>
            read_file · server.ts
            <span className="lens-settings-pv-chip-ok">✓</span>
          </span>
          <span className="lens-settings-pv-chip">
            <span className="lens-settings-pv-chip-glyph">$</span>
            bash · npm test
            <span
              className="lens-settings-pv-dot"
              data-tone="good"
              data-glow="true"
            />
          </span>
          <span className="lens-settings-pv-chip" data-tone="danger">
            ✕ spawn EBADF
          </span>
          <span className="lens-settings-pv-chip" data-tone="accent">
            #task-4627
          </span>
          <span className="lens-settings-pv-chip">design-review</span>
        </div>
        <span className="lens-settings-pv-mini-label">Window</span>
        <div className="lens-settings-pv-window">
          <div className="lens-settings-pv-window-head">
            <span className="lens-settings-pv-window-dot" />
            inspector · task-4627
          </div>
          <div className="lens-settings-pv-window-body">
            Floating layers use <code>overlay</code> + elevated shadow.
          </div>
        </div>
      </div>
    </div>
  );
}

function ChatPreview({ appearance }: { appearance: AppearanceSettings }) {
  return (
    // Live chat-width preview: the pane IS the transcript column, so the
    // slider visibly narrows/widens it (Operator: the knob previewed nothing).
    <div
      className="lens-settings-preview-chat"
      style={{ maxWidth: `${appearance.chatWidth}rem`, marginInline: "auto" }}
    >
      <div className="lens-settings-preview-bubble">
        Does the accent read well at this size?
      </div>
      <div className="lens-settings-preview-agent">
        Yes — bubbles, links like{" "}
        <span className="lens-settings-preview-link">this one</span>, and muted
        metadata all come from the same palette.
        <span className="lens-settings-preview-agent-meta">
          agent · just now
        </span>
      </div>
    </div>
  );
}

function CodePreview({ appearance }: { appearance: AppearanceSettings }) {
  return (
    <div
      className="lens-settings-preview-code"
      style={{
        fontFamily: appearance.codeFont,
        fontSize: `${appearance.codeFontSize}px`,
      }}
    >
      <div className="lens-settings-preview-code-head">
        <span className="lens-settings-preview-code-comment">
          {"// Code font preview · "}
        </span>
        <span>{appearance.codeFontSize}px</span>
      </div>
      <div className="lens-settings-preview-grid">
        <PreviewPane danger appearance={appearance} />
        <PreviewPane appearance={appearance} />
      </div>
    </div>
  );
}

const SURFACE_OPTIONS: ReadonlyArray<{ value: SurfaceFinish; label: string }> =
  [
    { value: "glass", label: "Glass" },
    { value: "matte", label: "Matte" },
  ];

const DENSITY_OPTIONS: ReadonlyArray<{ value: DensityMode; label: string }> = [
  { value: "comfortable", label: "Comfortable" },
  { value: "compact", label: "Compact" },
];

/** Named sizes and the exact one: two rows, or one in the quiet look, where a name sets the number. */
function SizeRows({ label, exactLabel, presets, value, min, max, unit, testidPrefix, onChange }: {
  label: string;
  exactLabel: string;
  presets: ReadonlyArray<{ label: string; value: number }>;
  value: number;
  min: number;
  max: number;
  unit?: string;
  testidPrefix: string;
  onChange: (value: number) => void;
}) {
  // The row that takes the other one in is the one with words of its own.
  const rowId = settingsRowId(unit ? label : exactLabel);
  const words = useRowWords(rowId);
  const options = presets.map((preset) => ({ value: String(preset.value), label: preset.label }));
  if (words) {
    const name = words.label ?? exactLabel;
    return (
      <SettingLine label={name} rowId={rowId} stacked>
        <OneOf label={name} value={String(value)} options={options} shown="Own size" testid={testidPrefix} onChange={(next) => onChange(Number(next))} />
        <NumberField label={name} value={value} min={min} max={max} unit={unit} onChange={onChange} />
      </SettingLine>
    );
  }
  return <>
    <ChoiceRow label={label} ariaLabel={label.endsWith("presets") ? label : `${label} presets`} options={options}
      value={String(value)} testidPrefix={testidPrefix} onChange={(next) => onChange(Number(next))} />
    {unit ? <FontSizeRow label={exactLabel} value={value} min={min} max={max} suffix={unit} onChange={onChange} />
      : <SliderRow label={exactLabel} value={value} min={min} max={max} suffix="rem" onChange={onChange} />}
  </>;
}

function PreviewPane({
  danger,
  appearance,
}: {
  danger?: boolean;
  appearance: AppearanceSettings;
}) {
  return (
    <div
      className="lens-settings-preview-pane"
      data-danger={danger ? "true" : "false"}
    >
      <div
        className="lens-settings-preview-stripe"
        style={{
          background: danger ? "var(--lens-danger)" : appearance.accent,
        }}
      />
      {[
        ["1", "const themePreview: ThemeConfig = {"],
        [
          "2",
          danger ? '  surface: "sidebar",' : '  surface: "sidebar-elevated",',
        ],
        [
          "3",
          danger ? '  accent: "#2563eb",' : `  accent: "${appearance.accent}",`,
        ],
        ["4", `  contrast: ${appearance.contrast},`],
        ["5", "};"],
      ].map(([line, code]) => (
        <div key={line} className="lens-settings-preview-line">
          <span
            className="lens-settings-preview-linenum"
            data-danger={danger ? "true" : "false"}
          >
            {line}
          </span>
          <span className="lens-settings-preview-code-text">{code}</span>
        </div>
      ))}
    </div>
  );
}

function ColorRow({
  label,
  value,
  testid,
  onChange,
}: {
  label: string;
  value: string;
  testid?: string;
  onChange: (value: string) => void;
}) {
  const words = useRowWords(settingsRowId(label));
  const [draft, setDraft] = useState(value.toUpperCase());

  useEffect(() => {
    setDraft(value.toUpperCase());
  }, [value]);

  if (words) return <SettingRow label={label}><ColourField label={words.label ?? label} value={value} testid={testid} onChange={onChange} /></SettingRow>;
  return (
    <SettingRow label={label}>
      <div className="lens-settings-color-chip">
        <span
          className="lens-settings-color-chip-swatch"
          style={{ background: value }}
        >
          <Input
            type="color"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            title={`${label} color`}
            aria-label={`${label} color`}
            className="lens-settings-color-input"
          />
        </span>
        <Input
          value={draft}
          data-testid={testid}
          onChange={(event) => {
            const next = event.target.value.toUpperCase();
            setDraft(next);
            if (/^#[0-9A-F]{6}$/.test(next)) onChange(next);
          }}
          onBlur={() => {
            if (!/^#[0-9A-F]{6}$/.test(draft)) setDraft(value.toUpperCase());
          }}
          className="lens-settings-color-chip-hex"
        />
      </div>
    </SettingRow>
  );
}

function FontFamilyRow({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Array<{ id: string; label: string; value: string }>;
  value: string;
  onChange: (value: string) => void;
}) {
  const selectedOption = options.find((option) => option.value === value);
  const words = useRowWords(settingsRowId(label));
  const [own, setOwn] = useState(!selectedOption);
  if (words) {
    const name = words.label ?? label;
    return <>
      <SettingRow label={label}>
        <OneOf label={name} value={own ? "custom" : selectedOption?.id ?? "custom"}
          options={[...options.map((option) => ({ value: option.id, label: option.label })), { value: "custom", label: "Another font" }]}
          onChange={(id) => {
            setOwn(id === "custom");
            const option = options.find((item) => item.id === id);
            if (option) onChange(option.value);
          }} />
      </SettingRow>
      {own || !selectedOption ? (
        <SettingLine label="Its name" hint="As the font is called on this computer." stacked>
          <TextField aria-label={`Name of the ${name.toLowerCase()}`} placeholder="For example Georgia" value={selectedOption ? "" : value}
            onChange={(event) => { if (event.target.value) onChange(event.target.value); }} />
        </SettingLine>
      ) : null}
    </>;
  }

  return (
    <SettingRow label={label}>
      <div className="lens-settings-font-family-row">
        <label className="lens-settings-select-wrapper-short">
          <Select
            value={selectedOption?.id ?? "custom"}
            onChange={(event) => {
              const option = options.find(
                (item) => item.id === event.target.value,
              );
              if (option) onChange(option.value);
            }}
            className="lens-settings-select-px3"
          >
            <option value="custom" disabled>
              Custom
            </option>
            {options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </Select>
          <ChevronDown className="lens-settings-select-caret-close" />
        </label>
        <Input
          value={value}
          title={value}
          onChange={(event) => onChange(event.target.value)}
          className="lens-settings-input-wide"
        />
      </div>
    </SettingRow>
  );
}

/** Bundled theme lineup (bundledThemes.json) — data, not code, so the same
 * entry shape works for community presets.json. "theme" entries pick a spine
 * theme by theme_id (null = the foundations Void base); "appearance" entries
 * apply the knob deltas in `settings`. */
const BUNDLED_THEMES = (
  bundledThemes as { themes: ThemePresetMeta[]; presets: ThemePresetMeta[] }
).themes;

/** Bundled picker-only presets (Dracula, One Dark, …) — seed the More-presets
 * modal; community presets.json entries append after them. */
const BUNDLED_PICKER_PRESETS = (
  bundledThemes as { themes: ThemePresetMeta[]; presets: ThemePresetMeta[] }
).presets;

const BUNDLED_THEME_IDS = new Set(
  [...BUNDLED_THEMES, ...BUNDLED_PICKER_PRESETS]
    .map((entry) => entry.theme_id)
    .filter((id): id is string => typeof id === "string"),
);

/** The color knobs the lineup owns. Picking ANY entry resets these (and
 * appearance entries also clear the spine theme) so selection is EXCLUSIVE:
 * one card, one look, one ✓ — a spine theme and a knob preset must never
 * stack (Operator: "I can select two themes at once" bug). Fonts/sizes are
 * personal ergonomics and survive theme switches. */
const DEFAULT_COLOR_KNOBS: AppearanceKnobs = {
  // Mode is part of an entry's canonical look: the three Obsidian themes are
  // dark identities (Paper pins light via its own settings). Without this,
  // clicking Void in light mode showed paper, not black.
  themeMode: DEFAULT_APPEARANCE.themeMode,
  accent: DEFAULT_APPEARANCE.accent,
  background: DEFAULT_APPEARANCE.background,
  foreground: DEFAULT_APPEARANCE.foreground,
  contrast: DEFAULT_APPEARANCE.contrast,
};

function colorKnobsAtDefault(appearance: AppearanceSettings): boolean {
  return (
    Object.keys(DEFAULT_COLOR_KNOBS) as Array<keyof AppearanceKnobs>
  ).every((key) => appearance[key] === DEFAULT_COLOR_KNOBS[key]);
}

function entryIsActive(
  entry: ThemePresetMeta,
  activeThemeId: string | null,
  appearance: AppearanceSettings,
): boolean {
  if (entry.kind === "theme") {
    return (
      (entry.theme_id ?? null) === activeThemeId &&
      colorKnobsAtDefault(appearance)
    );
  }
  if (activeThemeId !== null) return false;
  const knobs = normalizePresetKnobs(entry.settings);
  const keys = Object.keys(knobs) as Array<keyof typeof knobs>;
  return keys.length > 0 && keys.every((key) => appearance[key] === knobs[key]);
}

function PresetCardButton({
  entry,
  active,
  testid,
  onClick,
}: {
  entry: ThemePresetMeta;
  active: boolean;
  testid?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="lens-settings-identity-card"
      data-active={active ? "true" : "false"}
      aria-pressed={active}
      onClick={onClick}
      data-testid={testid}
    >
      {BUNDLED_PICKER_PRESETS.includes(entry) ? (
        <ThemeScreen id={entry.id} swatches={entry.swatches ?? []} />
      ) : (
        <span className="lens-settings-identity-swatches" aria-hidden="true">
          {(entry.swatches ?? []).map((color) => (
            <span key={color} style={{ background: color }} />
          ))}
        </span>
      )}
      <span className="lens-settings-identity-name">
        {entry.name}
        {active ? (
          <span className="lens-settings-identity-check">✓</span>
        ) : null}
      </span>
      <span className="lens-settings-identity-desc">{entry.desc}</span>
    </button>
  );
}

/** More-presets modal: bundled extras (Dracula, One Dark) + community
 * presets.json entries + user CSS themes, all as preset cards. */
function PresetPickerModal({
  open,
  onClose,
  presets,
  userThemes,
  activeThemeId,
  appearance,
  onApply,
  onPickUserTheme,
  onOpenFolder,
}: {
  open: boolean;
  onClose: () => void;
  presets: ThemePresetMeta[];
  userThemes: ReturnType<typeof useThemeLoader>["themes"];
  activeThemeId: string | null;
  appearance: AppearanceSettings;
  onApply: (entry: ThemePresetMeta) => void;
  onPickUserTheme: (themeId: string) => void;
  onOpenFolder: () => void;
}) {
  const look = useSettingsLook();
  if (!open) return null;
  const empty = presets.length === 0 && userThemes.length === 0;
  return (
    <ModalDialog
      title={look ? "More themes" : "More presets"}
      onClose={onClose}
      closeOnOverlayMouseDown
      panelClassName="lens-settings-preset-modal"
      panelProps={{ "data-testid": "preset-picker-modal" }}
    >
      {empty ? (
        <div className="lens-settings-preset-modal-empty">
          <p>
            No extra presets yet. Drop a presets.json or theme folders into the
            themes folder and reload.
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onOpenFolder}
          >
            Open themes folder
          </Button>
        </div>
      ) : (
        <div className="lens-settings-preset-modal-grid">
          {presets.map((entry) => (
            <PresetCardButton
              key={`preset:${entry.id}`}
              entry={entry}
              active={entryIsActive(entry, activeThemeId, appearance)}
              testid={`preset-${entry.id}`}
              onClick={() => onApply(entry)}
            />
          ))}
          {userThemes.map((theme) => (
            <PresetCardButton
              key={`theme:${theme.id}`}
              entry={{
                kind: "theme",
                id: theme.id,
                name: theme.name,
                desc: theme.version
                  ? `Custom CSS theme · v${theme.version}`
                  : "Custom CSS theme",
                theme_id: theme.id,
              }}
              active={activeThemeId === theme.id}
              testid={`preset-theme-${theme.id}`}
              onClick={() => onPickUserTheme(theme.id)}
            />
          ))}
        </div>
      )}
    </ModalDialog>
  );
}

/** settings-final: the bundled themes inline on ONE line, a picker for
 * community presets (<config>/themes/presets.json) + user CSS themes, and
 * the folded snippets/folder machinery behind Advanced — the one sanctioned
 * drift from the wire. Bring-your-own-theme eventually belongs to the
 * plugin system (deferred, low prio). */
function ThemesCard({
  loader,
  appearance,
  actions,
  onApplyKnobs,
}: {
  loader: ReturnType<typeof useThemeLoader>;
  appearance: AppearanceSettings;
  /** In the quiet look: what else can be done with a theme, in one line under the pictures. */
  actions?: ReactNode;
  onApplyKnobs: (knobs: AppearanceKnobs) => void;
}) {
  const activeThemeId = loader.activeThemeId ?? null;
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const userThemes = loader.themes.filter(
    (theme) => !BUNDLED_THEME_IDS.has(theme.id),
  );
  const activeUserTheme = userThemes.find(
    (theme) => theme.id === activeThemeId,
  );
  const applyEntry = (entry: ThemePresetMeta) => {
    if (entry.kind === "theme") {
      loader.selectTheme(entry.theme_id ?? null);
      onApplyKnobs(DEFAULT_COLOR_KNOBS);
    } else {
      loader.selectTheme(null);
      onApplyKnobs({
        ...DEFAULT_COLOR_KNOBS,
        ...normalizePresetKnobs(entry.settings),
      });
    }
  };
  const lineup = BUNDLED_THEMES;
  const pickerPresets = [...BUNDLED_PICKER_PRESETS, ...loader.presets];
  const previewIndex = lineup.findIndex((entry) => entry.id === previewId);
  const preview = lineup[previewIndex];
  const step = (delta: number) =>
    setPreviewId(
      lineup[(previewIndex + delta + lineup.length) % lineup.length].id,
    );
  const activeNames = [...lineup, ...pickerPresets]
    .filter((entry) => entryIsActive(entry, activeThemeId, appearance))
    .map((entry) => entry.name)
    .join(" + ");
  const headName = activeUserTheme?.name ?? (activeNames || "Custom");
  return (
    <section className="native-themes" data-settings-row="themes">
      {actions ? null : <div className="lens-settings-card-head">
        <h2 className="lens-settings-card-label">Themes</h2>
        {!lineup.some((entry) => entry.name === headName) && (
          <span className="lens-settings-identity-active">{headName}</span>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="lens-settings-identity-more"
          data-testid="identity-picker"
          onClick={() => setPickerOpen(true)}
        >
          More presets <ChevronRight size={14} />
        </Button>
      </div>}
      <PresetPickerModal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        presets={pickerPresets}
        userThemes={userThemes}
        activeThemeId={activeThemeId}
        appearance={appearance}
        onApply={(entry) => {
          applyEntry(entry);
          setPickerOpen(false);
        }}
        onPickUserTheme={(themeId) => {
          loader.selectTheme(themeId);
          setPickerOpen(false);
        }}
        onOpenFolder={loader.openFolder}
      />
      <div className="native-screens">
        {lineup.map((entry) => (
          <div className="native-tile" key={entry.id}>
            <button
              type="button"
              className="native-select"
              title={entry.desc ?? undefined}
              data-testid={`identity-${entry.id.replace("obsidian-", "")}`}
              aria-pressed={entryIsActive(entry, activeThemeId, appearance)}
              onClick={() => applyEntry(entry)}
            >
              <ThemeScreen id={entry.id} swatches={entry.swatches ?? []} />
              <span>
                {entry.name.replace("Obsidian ", "")}
                {entryIsActive(entry, activeThemeId, appearance) && (
                  <Check size={15} />
                )}
              </span>
            </button>
            <button
              type="button"
              className="native-zoom"
              aria-label={`Preview ${entry.name}`}
              onClick={() => setPreviewId(entry.id)}
            >
              <Search size={15} />
            </button>
          </div>
        ))}
      </div>
      {actions ? <>
        {lineup.some((entry) => entry.name === headName) ? null : <p className="lens-rows-after">In use: {headName}</p>}
        <div className="lens-row-actions native-theme-acts">
          <RowButton data-testid="identity-picker" onClick={() => setPickerOpen(true)}>More themes</RowButton>
          {actions}
        </div>
      </> : null}
      {preview && (
        <ModalDialog
          title={preview.name}
          onClose={() => setPreviewId(null)}
          closeOnOverlayMouseDown
          panelClassName="native-compare"
          footer={<>
            <Button variant="ghost" onClick={() => setPreviewId(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                applyEntry(preview);
                setPreviewId(null);
              }}
            >
              {actions ? `Use ${preview.name.replace("Obsidian ", "")}` : "Apply theme"}
            </Button>
          </>}
        >
          <ThemeScreen id={preview.id} swatches={preview.swatches ?? []} />
          <div className="native-step">
            <Button
              aria-label="Previous theme"
              variant="ghost"
              onClick={() => step(-1)}
            >
              <ArrowLeft size={16} />
            </Button>
            <span>Control Center</span>
            <Button
              aria-label="Next theme"
              variant="ghost"
              onClick={() => step(1)}
            >
              <ArrowRight size={16} />
            </Button>
          </div>
        </ModalDialog>
      )}
    </section>
  );
}

function AdvancedThemes({
  loader,
  openRequest,
}: {
  loader: ReturnType<typeof useThemeLoader>;
  /** Changes when search or a deep link targets this section. */
  openRequest?: number;
}) {
  const look = useSettingsLook();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  useEffect(() => {
    if (openRequest !== undefined) setAdvancedOpen(true);
  }, [openRequest]);
  if (look) return (
    <RowGroup title="Your own themes" rowId="custom-themes" after={loader.error || undefined}>
      <ThemeViewsRow onAllow={(asked) => void loader.allowViews(asked)} />
      <SettingRow label="Themes folder" stacked>
        <RowButton aria-label="Open the themes folder" onClick={loader.openFolder}>Open</RowButton>
        <RowButton kind="quiet" onClick={() => void loader.reload()}>Look again</RowButton>
      </SettingRow>
      {loader.snippets.map((snippet) => (
        <ToggleRow key={snippet.id} label={snippet.name} hint="A style from your folder." checked={loader.enabledSnippets.includes(snippet.id)}
          onChange={(enabled) => loader.toggleSnippet(snippet.id, enabled)} />
      ))}
    </RowGroup>
  );
  return (
    <div className="lens-settings-identity-advanced">
      <button
        type="button"
        className="lens-settings-identity-advanced-toggle"
        aria-expanded={advancedOpen}
        data-open={advancedOpen ? "true" : "false"}
        data-testid="identity-advanced-toggle"
        data-settings-row="custom-themes"
        onClick={() => setAdvancedOpen((open) => !open)}
      >
        <span aria-hidden="true">{advancedOpen ? "\u25be" : "\u25b8"}</span>
        Advanced · Custom themes
      </button>
      {advancedOpen ? (
        <div className="lens-settings-card-rows">
          <ThemeViewsRow onAllow={(asked) => void loader.allowViews(asked)} />
          {loader.snippets.map((snippet) => (
            <ToggleRow
              key={snippet.id}
              label={snippet.name}
              hint="CSS snippet"
              checked={loader.enabledSnippets.includes(snippet.id)}
              onChange={(enabled) => loader.toggleSnippet(snippet.id, enabled)}
            />
          ))}
          <SettingRow
            label="Themes folder"
            hint="Drop theme folders, snippet .css files, or a presets.json here."
          >
            <div className="lens-settings-card-actions">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={loader.openFolder}
              >
                Open themes folder
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void loader.reload()}
              >
                Reload
              </Button>
            </div>
          </SettingRow>
          {loader.error ? (
            <div className="lens-settings-row">
              <div className="lens-settings-row-label">
                <div className="lens-settings-row-hint">{loader.error}</div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
