import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronDown, Copy, Laptop, Moon, RotateCcw, Sun, Upload } from "lucide-react";
import {
  APPEARANCE_PRESETS,
  DEFAULT_APPEARANCE,
  exportAppearanceSettings,
  normalizeAppearanceSettings,
  resolvedColorKnobs,
  type AppearancePreset,
  type AppearanceSettings,
  type ThemeMode,
} from "@/lib/appearance";
import { Button, Input, Select } from "@/ui/design/primitives";
import { PromptDialog } from "@/ui/design/patterns";
import { useSettings, useThemeLoader } from "@/stores/workbench/appChrome";
import { fireUserAction } from "@/stores/userActions";
import {
  FontSizeRow,
  IconAction,
  SelectRow,
  SettingRow,
  SettingsGroup,
  SliderRow,
  ToggleRow,
} from "./controls";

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
  { id: "mono", label: "Mono", value: 'ui-monospace, "JetBrains Mono", monospace' },
];

const CODE_FONT_OPTIONS = [
  {
    id: "sfmono",
    label: "SF Mono",
    value:
      '"SFMono-Medium", "JetBrains Mono", Menlo, Monaco, Consolas, monospace',
  },
  { id: "jetbrains", label: "JetBrains", value: '"JetBrains Mono", monospace' },
  { id: "mono", label: "Mono", value: 'ui-monospace, Menlo, Monaco, Consolas, monospace' },
];

type PreviewTab = "components" | "chat" | "code";

const PREVIEW_TABS: Array<{ id: PreviewTab; label: string }> = [
  { id: "components", label: "Components" },
  { id: "chat", label: "Chat" },
  { id: "code", label: "Code" },
];

export function AppearancePage() {
  const { appearance, updateAppearance, replaceAppearance } = useSettings();
  const loader = useThemeLoader();
  useEffect(() => {
    void loader.reload();
    // reload identity is stable per runtime; run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [copied, setCopied] = useState(false);
  const [previewTab, setPreviewTab] = useState<PreviewTab>("components");
  const activePreset = useMemo(() => findPreset(appearance), [appearance]);
  // Color rows display MODE-RESOLVED values (paper defaults in light) —
  // edits still write the raw knob, which then counts as explicitly touched.
  const colorKnobs = useMemo(() => resolvedColorKnobs(appearance), [appearance]);

  const setThemeMode = (themeMode: ThemeMode) => {
    // Mode is a pure SIGNAL on the theming spine: foundations tokens.css
    // carries both mode palettes (`:root[data-theme=…]`) and untouched
    // knobs fall through to them, so light/dark/system need no knob
    // writes. The old chooser bulk-applied the paper/default preset here,
    // which destroyed user customizations on every switch and kept light
    // mode un-themable (it existed only as JS-written values).
    updateAppearance({ themeMode });
  };

  const applyPreset = (presetId: string) => {
    const preset = APPEARANCE_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    // Presets are starter DELTA-SETS on the spine: paper carries the light
    // defaults so it compiles to zero deltas in light mode; ember compiles
    // to its palette deltas. Applying one overwrites exactly the knobs it
    // names, through the same updateAppearance path as every dropdown.
    updateAppearance(preset.settings);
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
      <div className="lens-settings-stack">
        <div className="lens-settings-appearance-grid">
          <PreviewHero
            appearance={appearance}
            tab={previewTab}
            onTab={setPreviewTab}
          />
          <IdentityPresets loader={loader} />

          <SettingsCard label="Theme">
            <ThemeChooser value={appearance.themeMode} onChange={setThemeMode} />
            <div className="lens-settings-theme-sample">
              <span className="lens-settings-pv-dot" data-tone="good" />
              <span className="lens-settings-theme-sample-text">
                The quick brown fox.
              </span>
              <Button type="button" variant="primary" size="sm">
                Button
              </Button>
            </div>
          </SettingsCard>

          <SettingsCard label="Layout">
            <div className="lens-settings-card-rows">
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
          </SettingsCard>
          <SettingsCard label="Typography">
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
              <FontSizeRow
                label="UI font size"
                value={appearance.uiFontSize}
                min={10}
                max={32}
                suffix="px"
                onChange={(uiFontSize) => updateAppearance({ uiFontSize })}
              />
              <FontSizeRow
                label="Chat font size"
                value={appearance.chatFontSize}
                min={10}
                max={32}
                suffix="px"
                onChange={(chatFontSize) => updateAppearance({ chatFontSize })}
              />
              <FontSizeRow
                label="Code font size"
                value={appearance.codeFontSize}
                min={6}
                max={96}
                suffix="px"
                onChange={(codeFontSize) => updateAppearance({ codeFontSize })}
              />
              <SliderRow
                label="Chat width"
                value={appearance.chatWidth}
                min={40}
                max={72}
                suffix="rem"
                onChange={(chatWidth) => updateAppearance({ chatWidth })}
              />
            </div>
          </SettingsCard>

          <SettingsCard
            label="Colors"
            headExtra={
              <div className="lens-settings-card-actions">
                <IconAction
                  icon={<Upload className="lens-settings-icon-action-glyph" />}
                  onClick={importTheme}
                >
                  Import
                </IconAction>
                <IconAction
                  icon={<Copy className="lens-settings-icon-action-glyph" />}
                  onClick={copyTheme}
                >
                  {copied ? "Copied" : "Copy theme"}
                </IconAction>
                <PresetSelect
                  activePreset={activePreset}
                  presets={APPEARANCE_PRESETS}
                  onChange={applyPreset}
                />
              </div>
            }
          >
            <div className="lens-settings-card-rows">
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
          </SettingsCard>

        </div>

        <CommunityThemesSection loader={loader} />

        <div className="lens-settings-page-footer">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="appearance-reset"
            onClick={() => replaceAppearance(DEFAULT_APPEARANCE)}
          >
            <RotateCcw className="lens-settings-glyph-md" />
            Reset Appearance
          </Button>
        </div>
      </div>
    </div>
  );
}

/** settings-final card: small-caps mono label row above the card body. */
function SettingsCard({
  label,
  span2,
  headExtra,
  className,
  children,
}: {
  label?: string;
  span2?: boolean;
  headExtra?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={`lens-settings-card${className ? ` ${className}` : ""}`}
      data-span2={span2 ? "true" : "false"}
    >
      {label || headExtra ? (
        <div className="lens-settings-card-head">
          {label ? (
            <span className="lens-settings-card-label">{label}</span>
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
  appearance,
  tab,
  onTab,
}: {
  appearance: AppearanceSettings;
  tab: PreviewTab;
  onTab: (tab: PreviewTab) => void;
}) {
  return (
    <SettingsCard
      label="Preview"
      span2
      headExtra={
        <>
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
          <span className="lens-settings-card-note">
            reflects theme + preset live
          </span>
        </>
      }
    >
      {tab === "components" ? <ComponentsPreview /> : null}
      {tab === "chat" ? <ChatPreview /> : null}
      {tab === "code" ? <CodePreview appearance={appearance} /> : null}
    </SettingsCard>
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

function ChatPreview() {
  return (
    <div className="lens-settings-preview-chat">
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
        style={{ background: danger ? "var(--lens-danger)" : appearance.accent }}
      />
      {[
        ["1", "const themePreview: ThemeConfig = {"],
        ["2", danger ? '  surface: "sidebar",' : '  surface: "sidebar-elevated",'],
        ["3", danger ? '  accent: "#2563eb",' : `  accent: "${appearance.accent}",`],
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

function PresetSelect({
  activePreset,
  presets,
  onChange,
}: {
  activePreset: AppearancePreset | null;
  presets: AppearancePreset[];
  onChange: (presetId: string) => void;
}) {
  return (
    <label className="lens-settings-preset-select-wrapper">
      <span className="lens-settings-preset-label">Aa</span>
      <Select
        value={activePreset?.id ?? ""}
        onChange={(event) => onChange(event.target.value)}
        title="Theme preset"
        className="lens-settings-select-padded"
      >
        <option value="" disabled>
          Custom
        </option>
        {presets.map((preset) => (
          <option key={preset.id} value={preset.id}>
            {preset.name}
          </option>
        ))}
      </Select>
      <ChevronDown className="lens-settings-select-caret" />
    </label>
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
      <div
        className="lens-settings-color-swatch"
        style={{ background: value, color: readableText(value) }}
      >
        <Input
          type="color"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          title={`${label} color`}
          aria-label={`${label} color`}
          className="lens-settings-color-input"
        />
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
          className="lens-settings-color-text-input"
          style={{ color: "inherit" }}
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
              const option = options.find((item) => item.id === event.target.value);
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
          onChange={(event) => onChange(event.target.value)}
          className="lens-settings-input-wide"
        />
      </div>
    </SettingRow>
  );
}

const IDENTITY_PRESETS = [
  {
    id: null,
    name: "Obsidian Void",
    desc: "Monochrome base — color carries state, never chrome.",
    swatches: ["#000000", "#161616", "#2c2c2c"],
  },
  {
    id: "obsidian-prism",
    name: "Obsidian Prism",
    desc: "Warm violet identity over the Void base.",
    swatches: ["#0a0a0a", "#c792ea", "#4cc6dc"],
  },
  {
    id: "obsidian-nocturne",
    name: "Obsidian Nocturne",
    desc: "Cool night-blue identity over the Void base.",
    swatches: ["#0a0a0a", "#82a6e8", "#4fd2be"],
  },
] as const;

/** settings-final: the bundled theme lineup as first-class cards. Selecting
 * one drives the SAME spine picker as Community themes (theme layer). */
function IdentityPresets({
  loader,
}: {
  loader: ReturnType<typeof useThemeLoader>;
}) {
  const activeId = loader.activeThemeId ?? null;
  const activeName =
    IDENTITY_PRESETS.find((preset) => preset.id === activeId)?.name ?? "Custom";
  return (
    <SettingsCard
      label="Identity preset"
      span2
      headExtra={
        <span className="lens-settings-identity-active">{activeName}</span>
      }
    >
      <div className="lens-settings-identity-grid">
        {IDENTITY_PRESETS.map((preset) => {
          const active = activeId === preset.id;
          return (
            <button
              key={preset.name}
              type="button"
              className="lens-settings-identity-card"
              data-active={active ? "true" : "false"}
              onClick={() => loader.selectTheme(preset.id)}
              data-testid={`identity-${(preset.id ?? "void").replace("obsidian-", "")}`}
            >
              <span className="lens-settings-identity-swatches" aria-hidden="true">
                {preset.swatches.map((color) => (
                  <span key={color} style={{ background: color }} />
                ))}
              </span>
              <span className="lens-settings-identity-name">
                {preset.name}
                {active ? (
                  <span className="lens-settings-identity-check">✓</span>
                ) : null}
              </span>
              <span className="lens-settings-identity-desc">{preset.desc}</span>
            </button>
          );
        })}
      </div>
    </SettingsCard>
  );
}

function findPreset(settings: AppearanceSettings): AppearancePreset | null {
  return (
    APPEARANCE_PRESETS.find((preset) =>
      (Object.keys(preset.settings) as Array<keyof AppearancePreset["settings"]>).every(
        (key) => preset.settings[key] === settings[key],
      ),
    ) ?? null
  );
}

function readableText(hex: string): string {
  const raw = hex.replace("#", "");
  const r = Number.parseInt(raw.slice(0, 2), 16);
  const g = Number.parseInt(raw.slice(2, 4), 16);
  const b = Number.parseInt(raw.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.58 ? "var(--lens-bg-primary)" : "var(--lens-text-primary)";
}

function CommunityThemesSection({
  loader,
}: {
  loader: ReturnType<typeof useThemeLoader>;
}) {
  return (
    <SettingsGroup
      title="Community themes"
      actions={
        <>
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
        </>
      }
    >
        <SelectRow
          label="Theme"
          hint={
            loader.root
              ? `CSS themes loaded from ${loader.root}/themes`
              : "CSS themes override every shipped style."
          }
          value={loader.activeThemeId ?? ""}
          options={[
            { value: "", label: "Default (Obsidian Void)" },
            ...loader.themes.map((theme) => ({
              value: theme.id,
              label: theme.version
                ? `${theme.name} (${theme.version})`
                : theme.name,
            })),
          ]}
          onChange={(value) => loader.selectTheme(value || null)}
        />
        {loader.snippets.map((snippet) => (
          <ToggleRow
            key={snippet.id}
            label={snippet.name}
            hint="CSS snippet"
            checked={loader.enabledSnippets.includes(snippet.id)}
            onChange={(enabled) => loader.toggleSnippet(snippet.id, enabled)}
          />
        ))}
        {loader.snippets.length === 0 ? (
          <div className="lens-settings-row">
            <div className="lens-settings-row-label">
              <div className="lens-settings-row-hint">
                Drop .css files into the snippets folder to toggle small
                tweaks individually.
              </div>
            </div>
          </div>
        ) : null}
        {loader.error ? (
          <div className="lens-settings-row">
            <div className="lens-settings-row-label">
              <div className="lens-settings-row-hint">{loader.error}</div>
            </div>
          </div>
        ) : null}
    </SettingsGroup>
  );
}
