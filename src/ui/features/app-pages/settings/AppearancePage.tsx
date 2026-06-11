import { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  Copy,
  Laptop,
  Moon,
  RotateCcw,
  Sun,
  Upload,
} from "lucide-react";
import {
  APPEARANCE_PRESETS,
  DEFAULT_APPEARANCE,
  exportAppearanceSettings,
  normalizeAppearanceSettings,
  type AppearancePreset,
  type AppearanceSettings,
  type ThemeMode,
} from "@/lib/appearance";
import { Button, Input, Select } from "@/ui/design/primitives";
import { PromptDialog } from "@/ui/design/patterns";
import { useSettings } from "@/stores/workbench/appChrome";
import {
  FontSizeRow,
  IconAction,
  SettingRow,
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

export function AppearancePage() {
  const { appearance, updateAppearance, replaceAppearance } = useSettings();
  const [copied, setCopied] = useState(false);
  const activePreset = useMemo(() => findPreset(appearance), [appearance]);

  const setThemeMode = (themeMode: ThemeMode) => {
    const base =
      themeMode === "light"
        ? APPEARANCE_PRESETS.find((preset) => preset.id === "paper")
        : APPEARANCE_PRESETS.find((preset) => preset.id === "codex");
    updateAppearance({
      ...(base?.settings ?? {}),
      themeMode,
    });
  };

  const applyPreset = (presetId: string) => {
    const preset = APPEARANCE_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    updateAppearance(preset.settings);
  };

  const copyTheme = () => {
    const text = exportAppearanceSettings(appearance);
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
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
      <header className="mb-10">
        <h1 className="text-xl font-medium">Appearance</h1>
      </header>

      <div className="flex flex-col gap-3">
        <section className="overflow-hidden rounded-lg border bg-card">
          <ThemeChooser value={appearance.themeMode} onChange={setThemeMode} />
          <ThemePreview appearance={appearance} />
        </section>

        <section className="overflow-hidden rounded-lg border bg-card">
          <div className="grid min-h-14 grid-cols-[1fr_auto_auto_auto] items-center gap-3 px-4">
            <h2 className="text-base text-muted-foreground">
              {appearance.themeMode === "light" ? "Light" : "Dark"} theme
            </h2>
            <IconAction icon={<Upload className="size-3.5" />} onClick={importTheme}>
              Import
            </IconAction>
            <IconAction icon={<Copy className="size-3.5" />} onClick={copyTheme}>
              {copied ? "Copied" : "Copy theme"}
            </IconAction>
            <PresetSelect
              activePreset={activePreset}
              presets={APPEARANCE_PRESETS}
              onChange={applyPreset}
            />
          </div>

          <div className="divide-y">
            <ColorRow
              label="Accent"
              value={appearance.accent}
              onChange={(accent) => updateAppearance({ accent })}
            />
            <ColorRow
              label="Background"
              value={appearance.background}
              onChange={(background) => updateAppearance({ background })}
            />
            <ColorRow
              label="Foreground"
              value={appearance.foreground}
              onChange={(foreground) => updateAppearance({ foreground })}
            />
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
            <ToggleRow
              label="Translucent sidebar"
              checked={appearance.translucentSidebar}
              onChange={(translucentSidebar) =>
                updateAppearance({ translucentSidebar })
              }
            />
            <SliderRow
              label="Contrast"
              value={appearance.contrast}
              min={0}
              max={100}
              onChange={(contrast) => updateAppearance({ contrast })}
            />
          </div>
        </section>

        <section className="overflow-hidden rounded-lg border bg-card">
          <div className="divide-y">
            <FontSizeRow
              label="UI font size"
              hint="Adjust the Lens UI text scale"
              value={appearance.uiFontSize}
              min={10}
              max={32}
              suffix="px"
              onChange={(uiFontSize) => updateAppearance({ uiFontSize })}
            />
            <FontSizeRow
              label="Chat font size"
              hint="Adjust only the chat transcript text"
              value={appearance.chatFontSize}
              min={10}
              max={32}
              suffix="px"
              onChange={(chatFontSize) => updateAppearance({ chatFontSize })}
            />
            <SliderRow
              label="Chat width"
              hint="Maximum width for the transcript and composer."
              value={appearance.chatWidth}
              min={40}
              max={72}
              suffix="rem"
              onChange={(chatWidth) => updateAppearance({ chatWidth })}
            />
            <FontSizeRow
              label="Code font size"
              hint="Adjust the base size used for code across chats and files"
              value={appearance.codeFontSize}
              min={6}
              max={96}
              suffix="px"
              onChange={(codeFontSize) => updateAppearance({ codeFontSize })}
            />
          </div>
        </section>

        <div className="pt-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => replaceAppearance(DEFAULT_APPEARANCE)}
          >
            <RotateCcw className="size-3.5" />
            Reset Appearance
          </Button>
        </div>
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
    <div className="flex flex-wrap items-center justify-between gap-4 px-3 py-3">
      <div>
        <h2 className="text-sm font-medium">Theme</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Use light, dark, or match your system
        </p>
      </div>
      <div className="flex items-center gap-1">
        {THEME_OPTIONS.map(({ value: option, label, Icon }) => (
          <Button
            key={option}
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onChange(option)}
            aria-pressed={value === option}
            className={`flex h-8 items-center gap-1.5 rounded-full px-3 text-sm transition-colors ${
              value === option
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <Icon className="size-4" />
            <span>{label}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}

function ThemePreview({ appearance }: { appearance: AppearanceSettings }) {
  return (
    <div className="overflow-hidden border-t bg-[var(--lens-surface-inset)]">
      <div
        className="flex min-h-12 items-center gap-3 border-b border-border px-4"
        style={{
          color: appearance.foreground,
          fontFamily: appearance.uiFont,
          fontSize: `${appearance.uiFontSize}px`,
        }}
      >
        <span className="size-2 rounded-full" style={{ background: appearance.accent }} />
        <div className="min-w-0">
          <div className="truncate">The quick brown fox jumps over the lazy dog.</div>
          <div className="truncate opacity-60" style={{ fontSize: "0.82em" }}>
            UI font preview · {appearance.uiFontSize}px
          </div>
        </div>
        <span
          className="ml-auto shrink-0 rounded-md border border-border px-2 py-0.5"
          style={{ fontSize: `${appearance.uiFontSize}px` }}
        >
          Button
        </span>
      </div>
      <div
        className="font-mono"
        style={{
          fontFamily: appearance.codeFont,
          fontSize: `${appearance.codeFontSize}px`,
        }}
      >
        <div className="border-b border-border px-4 py-2 text-[var(--lens-good)]">
          <span className="text-muted-foreground">// Code font preview · </span>
          <span>{appearance.codeFontSize}px</span>
        </div>
        <div className="grid min-h-[114px] grid-cols-2">
          <PreviewPane danger appearance={appearance} />
          <PreviewPane appearance={appearance} />
        </div>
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
      className={`relative overflow-hidden px-4 py-3 ${
        danger ? "bg-red-950/35" : "bg-green-950/35"
      }`}
    >
      <div
        className="absolute inset-y-0 left-0 w-1"
        style={{ background: danger ? "var(--lens-danger)" : appearance.accent }}
      />
      {[
        ["1", "const themePreview: ThemeConfig = {"],
        ["2", danger ? '  surface: "sidebar",' : '  surface: "sidebar-elevated",'],
        ["3", danger ? '  accent: "#2563eb",' : `  accent: "${appearance.accent}",`],
        ["4", `  contrast: ${appearance.contrast},`],
        ["5", "};"],
      ].map(([line, code]) => (
        <div key={line} className="grid grid-cols-[2rem_1fr] gap-3 leading-6">
          <span className={danger ? "text-red-400" : "text-emerald-400"}>
            {line}
          </span>
          <span className="truncate text-orange-300">{code}</span>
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
    <label className="relative flex h-9 min-w-56 items-center">
      <span className="pointer-events-none absolute left-4 text-xs font-semibold text-[var(--lens-accent)]">
        Aa
      </span>
      <Select
        value={activePreset?.id ?? ""}
        onChange={(event) => onChange(event.target.value)}
        title="Theme preset"
        className="h-9 w-full bg-secondary px-10 text-sm"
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
      <ChevronDown className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
    </label>
  );
}

function ColorRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value.toUpperCase());

  useEffect(() => {
    setDraft(value.toUpperCase());
  }, [value]);

  return (
    <SettingRow label={label}>
      <div
        className="flex w-36 items-center gap-2 rounded-lg px-2 py-1.5 text-xs"
        style={{ background: value, color: readableText(value) }}
      >
        <Input
          type="color"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          title={`${label} color`}
          aria-label={`${label} color`}
          className="size-4 shrink-0 rounded-full border bg-transparent p-0"
        />
        <Input
          value={draft}
          onChange={(event) => {
            const next = event.target.value.toUpperCase();
            setDraft(next);
            if (/^#[0-9A-F]{6}$/.test(next)) onChange(next);
          }}
          onBlur={() => {
            if (!/^#[0-9A-F]{6}$/.test(draft)) setDraft(value.toUpperCase());
          }}
          className="h-6 border-0 bg-transparent px-0 text-xs shadow-none focus-visible:ring-0"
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
      <div className="flex items-center gap-2">
        <label className="relative flex h-9 w-32 items-center">
          <Select
            value={selectedOption?.id ?? "custom"}
            onChange={(event) => {
              const option = options.find((item) => item.id === event.target.value);
              if (option) onChange(option.value);
            }}
            className="h-9 w-full bg-secondary px-3 text-sm"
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
          <ChevronDown className="pointer-events-none absolute right-2.5 size-4 text-muted-foreground" />
        </label>
        <Input
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="h-9 w-72 rounded-lg text-sm"
        />
      </div>
    </SettingRow>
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
