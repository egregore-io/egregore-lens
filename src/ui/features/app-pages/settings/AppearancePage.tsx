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
import { ThemeScreen } from "./ThemeScreen";
import bundledThemes from "./bundledThemes.json";
import "./nativeSettings.css";
import { Button, Input, Select } from "@/ui/design/primitives";
import { ModalDialog, PromptDialog } from "@/ui/design/patterns";
import { useSettings, useThemeLoader } from "@/stores/workbench/appChrome";
import { fireUserAction } from "@/stores/userActions";
import {
  FontSizeRow,
  IconAction,
  SettingRow,
  SliderRow,
  ToggleRow,
  settingsRowId,
} from "./controls";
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

export function AppearancePage({
  sectionId,
  focusSeq,
  onSectionChange,
}: NativeSettingsRenderProps = {}) {
  const { appearance, updateAppearance, replaceAppearance } = useSettings();
  const loader = useThemeLoader();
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
  const [previewTab, setPreviewTab] = useState<PreviewTab>("workbench");
  // Color rows display MODE-RESOLVED values (paper defaults in light) —
  // edits still write the raw knob, which then counts as explicitly touched.
  const colorKnobs = useMemo(
    () => resolvedColorKnobs(appearance),
    [appearance],
  );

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
      setImportError("That theme JSON could not be parsed.");
    }
  };

  return (
    <div>
      <PromptDialog
        open={importOpen}
        title="Import theme"
        description="Paste a Lens appearance theme JSON object."
        confirmLabel="Import"
        multiline
        error={importError}
        onSubmit={submitImportTheme}
        onCancel={() => setImportOpen(false)}
      />
      <div className="lens-settings-stack native-appearance">
        <ThemesCard
          loader={loader}
          appearance={appearance}
          onApplyKnobs={updateAppearance}
        />
        <div className="native-theme-actions">
          <IconAction
            icon={<Upload className="lens-settings-icon-action-glyph" />}
            rowId="import-theme"
            onClick={importTheme}
          >
            Import theme
          </IconAction>
          <IconAction
            icon={<Copy className="lens-settings-icon-action-glyph" />}
            rowId="copy-theme"
            onClick={copyTheme}
          >
            {copied ? "Copied" : "Copy theme"}
          </IconAction>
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
            {panel === "Layout" && (
              <div className="lens-settings-card-rows">
                <div className="lens-settings-surface-row" data-settings-row="mode">
                  <span className="lens-settings-surface-label">Mode</span>
                  <ThemeChooser
                    value={appearance.themeMode}
                    onChange={setThemeMode}
                  />
                </div>
                <SurfaceFinishRow
                  value={appearance.surface}
                  onChange={(surface) => updateAppearance({ surface })}
                />
                <DensityRow
                  value={appearance.density}
                  onChange={(density) => updateAppearance({ density })}
                />
                <ToggleRow
                  label="Translucent sidebar"
                  checked={appearance.translucentSidebar}
                  testid="appearance-translucent-toggle"
                  onChange={(translucentSidebar) =>
                    updateAppearance({ translucentSidebar })
                  }
                />
                <SliderRow
                  label="Contrast"
                  value={colorKnobs.contrast}
                  min={0}
                  max={100}
                  onChange={(contrast) => updateAppearance({ contrast })}
                />
              </div>
            )}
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
                <div className="lens-settings-card-rows">
                  <FontFamilyRow
                    label="UI font"
                    options={UI_FONT_OPTIONS}
                    value={appearance.uiFont}
                    onChange={(uiFont) => updateAppearance({ uiFont })}
                  />
                  <FontFamilyRow
                    label="Code font"
                    options={CODE_FONT_OPTIONS}
                    value={appearance.codeFont}
                    onChange={(codeFont) => updateAppearance({ codeFont })}
                  />
                  <PresetPillsRow
                    label="Font size"
                    ariaLabel="Font size presets"
                    presets={UI_FONT_SIZE_PRESETS}
                    value={appearance.uiFontSize}
                    testidPrefix="appearance-font-size"
                    onChange={(uiFontSize) => updateAppearance({ uiFontSize })}
                  />
                  <FontSizeRow
                    label="UI font size"
                    value={appearance.uiFontSize}
                    min={14}
                    max={24}
                    suffix="px"
                    onChange={(uiFontSize) => updateAppearance({ uiFontSize })}
                  />
                  <FontSizeRow
                    label="Code font size"
                    value={appearance.codeFontSize}
                    min={6}
                    max={96}
                    suffix="px"
                    onChange={(codeFontSize) =>
                      updateAppearance({ codeFontSize })
                    }
                  />
                  <PresetPillsRow
                    label="Chat width presets"
                    ariaLabel="Chat width presets"
                    presets={CHAT_WIDTH_PRESETS}
                    value={appearance.chatWidth}
                    testidPrefix="appearance-chat-width"
                    onChange={(chatWidth) => updateAppearance({ chatWidth })}
                  />
                  <SliderRow
                    label="Chat width"
                    value={appearance.chatWidth}
                    min={40}
                    max={72}
                    suffix="rem"
                    onChange={(chatWidth) => {
                      updateAppearance({ chatWidth });
                    }}
                  />
                </div>
              </>
            )}
            {panel === "Colors" && (
              <div className="lens-settings-colors-inline">
                <ColorRow
                  label="Accent"
                  value={colorKnobs.accent}
                  testid="appearance-accent-hex"
                  onChange={(accent) => updateAppearance({ accent })}
                />
                <ColorRow
                  label="Background"
                  value={colorKnobs.background}
                  onChange={(background) => updateAppearance({ background })}
                />
                <ColorRow
                  label="Foreground"
                  value={colorKnobs.foreground}
                  onChange={(foreground) => updateAppearance({ foreground })}
                />
              </div>
            )}
          </SettingsCard>
          <PreviewHero
            appearance={appearance}
            tab={previewTab}
            onTab={setPreviewTab}
            activeThemeId={loader.activeThemeId ?? null}
          />
        </div>
        <AdvancedThemes
          loader={loader}
          openRequest={sectionId === "advanced" ? (focusSeq ?? 0) : undefined}
        />
      </div>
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
  const selected = [...BUNDLED_THEMES, ...BUNDLED_PICKER_PRESETS].find(
    (entry) => entryIsActive(entry, activeThemeId, appearance),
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
      {tab === "components" && <ComponentsPreview />}
      {tab === "chat" && <ChatPreview appearance={appearance} />}
      {tab === "code" && <CodePreview appearance={appearance} />}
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

/** Miniature 3-plate workbench specimen (v27 B-161): renders left rail, center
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
              Pliny · idle
            </div>
            <div className="lens-settings-pv-wb-row">quill · 2</div>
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
            <span>Pliny</span>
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
              <span>Message Pliny…</span>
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
    // slider visibly narrows/widens it (Owner: the knob previewed nothing).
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

// Surface Finish (v23): Glass = translucent plates on a lit stage; Matte = the
// same plates, flat and solid.
function SurfaceFinishRow({
  value,
  onChange,
}: {
  value: SurfaceFinish;
  onChange: (value: SurfaceFinish) => void;
}) {
  return (
    <div className="lens-settings-surface-row" data-settings-row="surface-finish">
      <span className="lens-settings-surface-label">Surface finish</span>
      <div
        className="lens-settings-theme-button-group"
        role="group"
        aria-label="Surface finish"
      >
        {SURFACE_OPTIONS.map(({ value: option, label }) => (
          <Button
            key={option}
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onChange(option)}
            aria-pressed={value === option}
            className="lens-settings-theme-button"
            data-testid={`appearance-surface-${option}`}
          >
            <span>{label}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}

function DensityRow({
  value,
  onChange,
}: {
  value: DensityMode;
  onChange: (value: DensityMode) => void;
}) {
  return (
    <div className="lens-settings-surface-row" data-settings-row="density">
      <span className="lens-settings-surface-label">Density</span>
      <div
        className="lens-settings-theme-button-group"
        role="group"
        aria-label="Density"
      >
        {DENSITY_OPTIONS.map(({ value: option, label }) => (
          <Button
            key={option}
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onChange(option)}
            aria-pressed={value === option}
            className="lens-settings-theme-button"
            data-testid={`appearance-density-${option}`}
          >
            <span>{label}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}

function PresetPillsRow({
  label,
  ariaLabel,
  presets,
  value,
  testidPrefix,
  onChange,
}: {
  label: string;
  ariaLabel: string;
  presets: ReadonlyArray<{ label: string; value: number }>;
  value: number;
  testidPrefix: string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="lens-settings-surface-row" data-settings-row={settingsRowId(label)}>
      <span className="lens-settings-surface-label">{label}</span>
      <div
        className="lens-settings-theme-button-group"
        role="group"
        aria-label={ariaLabel}
      >
        {presets.map((preset) => (
          <Button
            key={preset.label}
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onChange(preset.value)}
            aria-pressed={value === preset.value}
            className="lens-settings-theme-button"
            data-testid={`${testidPrefix}-${preset.label.toLowerCase()}`}
          >
            <span>{preset.label}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}

function ThemeChooser({
  value,
  onChange,
}: {
  value: ThemeMode;
  onChange: (value: ThemeMode) => void;
}) {
  return (
    <div className="lens-settings-theme-chooser">
      <div className="lens-settings-theme-button-group">
        {THEME_OPTIONS.map(({ value: option, label, Icon }) => (
          <Button
            key={option}
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onChange(option)}
            aria-pressed={value === option}
            className="lens-settings-theme-button"
            data-testid={`appearance-theme-${option}`}
          >
            <Icon className="lens-settings-theme-button-icon" />
            <span>{label}</span>
          </Button>
        ))}
      </div>
    </div>
  );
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
  const [draft, setDraft] = useState(value.toUpperCase());

  useEffect(() => {
    setDraft(value.toUpperCase());
  }, [value]);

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
 * stack (Owner: "I can select two themes at once" bug). Fonts/sizes are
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
  if (!open) return null;
  const empty = presets.length === 0 && userThemes.length === 0;
  return (
    <ModalDialog
      title="More presets"
      onClose={onClose}
      closeOnOverlayMouseDown
      overlayClassName="lens-prompt-dialog-overlay"
      panelClassName="lens-settings-preset-modal"
      titlebarClassName="lens-settings-preset-modal-titlebar"
      bodyClassName="lens-settings-preset-modal-body"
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
  onApplyKnobs,
}: {
  loader: ReturnType<typeof useThemeLoader>;
  appearance: AppearanceSettings;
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
      <div className="lens-settings-card-head">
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
      </div>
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
      {preview && (
        <ModalDialog
          title={preview.name}
          onClose={() => setPreviewId(null)}
          closeOnOverlayMouseDown
          overlayClassName="lens-prompt-dialog-overlay"
          panelClassName="lens-settings-preset-modal native-compare"
          titlebarClassName="lens-settings-preset-modal-titlebar"
          bodyClassName="lens-settings-preset-modal-body"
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
          <div className="native-confirm">
            <Button variant="ghost" onClick={() => setPreviewId(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                applyEntry(preview);
                setPreviewId(null);
              }}
            >
              Apply theme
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
  const [advancedOpen, setAdvancedOpen] = useState(false);
  useEffect(() => {
    if (openRequest !== undefined) setAdvancedOpen(true);
  }, [openRequest]);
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
