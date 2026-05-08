import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ChevronDown,
  Copy,
  FlaskConical,
  Laptop,
  Moon,
  Palette,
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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSettings } from "./SettingsContext";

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
      '"SFMono-Medium", "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace',
  },
  { id: "jetbrains", label: "JetBrains", value: '"JetBrains Mono", monospace' },
  { id: "mono", label: "Mono", value: 'ui-monospace, Menlo, Monaco, Consolas, monospace' },
];

export function SettingsPage() {
  const { closeSettings } = useSettings();
  const [section, setSection] = useState<"appearance" | "experimental">(
    "appearance",
  );

  return (
    <div className="lens-settings-page flex min-h-0 flex-1 bg-background text-foreground">
      <aside className="flex w-[288px] shrink-0 flex-col border-r bg-card px-2 py-10">
        <button
          type="button"
          onClick={closeSettings}
          className="mb-5 flex h-9 items-center gap-2 rounded-md px-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          <span>Back to app</span>
        </button>

        <nav className="flex flex-col gap-1">
          <button
            type="button"
            onClick={() => setSection("appearance")}
            className={`flex h-8 items-center gap-3 rounded-md px-2 text-left text-sm ${
              section === "appearance"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <Palette className="size-4" />
            <span>Appearance</span>
          </button>
          <button
            type="button"
            onClick={() => setSection("experimental")}
            className={`flex h-8 items-center gap-3 rounded-md px-2 text-left text-sm ${
              section === "experimental"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <FlaskConical className="size-4" />
            <span>Experimental</span>
          </button>
        </nav>
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[648px] px-0 pb-20 pt-16">
          {section === "appearance" ? <AppearancePage /> : <ExperimentalPage />}
        </div>
      </main>
    </div>
  );
}

function ExperimentalPage() {
  const { experimental, updateExperimental } = useSettings();

  return (
    <div>
      <header className="mb-10">
        <h1 className="text-xl font-medium">Experimental</h1>
      </header>

      <section className="overflow-hidden rounded-lg border bg-card">
        <div className="divide-y">
          <TextInputRow
            label="External editor command"
            hint="Optional. Leave blank to use the OS default opener; use {path} if the command needs a placeholder."
            value={experimental.externalEditorCommand}
            placeholder="xdg-open {path}"
            onChange={(externalEditorCommand) =>
              updateExperimental({ externalEditorCommand })
            }
          />
        </div>
      </section>
    </div>
  );
}

function AppearancePage() {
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

  const importTheme = () => {
    const raw = window.prompt("Paste a Lens appearance theme JSON object:");
    if (!raw) return;
    try {
      replaceAppearance(normalizeAppearanceSettings(JSON.parse(raw)));
    } catch {
      window.alert("That theme JSON could not be parsed.");
    }
  };

  return (
    <div>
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
          <button
            key={option}
            type="button"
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
          </button>
        ))}
      </div>
    </div>
  );
}

function ThemePreview({ appearance }: { appearance: AppearanceSettings }) {
  return (
    <div className="overflow-hidden border-t bg-[#0d0d0f]">
      <div
        className="flex min-h-12 items-center gap-3 border-b border-white/10 px-4"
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
        <button
          type="button"
          className="ml-auto shrink-0 rounded-md border border-white/15 px-2 py-0.5"
          style={{ fontSize: `${appearance.uiFontSize}px` }}
        >
          Button
        </button>
      </div>
      <div
        className="font-mono"
        style={{
          fontFamily: appearance.codeFont,
          fontSize: `${appearance.codeFontSize}px`,
        }}
      >
        <div className="border-b border-white/10 px-4 py-2 text-emerald-300">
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
        style={{ background: danger ? "#ef4444" : appearance.accent }}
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
      <select
        value={activePreset?.id ?? ""}
        onChange={(event) => onChange(event.target.value)}
        title="Theme preset"
        className="h-9 w-full appearance-none rounded-lg border bg-secondary px-10 pr-9 text-sm outline-none focus:border-ring"
      >
        <option value="" disabled>
          Custom
        </option>
        {presets.map((preset) => (
          <option key={preset.id} value={preset.id}>
            {preset.name}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
    </label>
  );
}

function IconAction({
  icon,
  children,
  onClick,
}: {
  icon: ReactNode;
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-8 items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {icon}
      <span>{children}</span>
    </button>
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
        <input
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
          <select
            value={selectedOption?.id ?? "custom"}
            onChange={(event) => {
              const option = options.find((item) => item.id === event.target.value);
              if (option) onChange(option.value);
            }}
            className="h-9 w-full appearance-none rounded-lg border bg-secondary px-3 pr-8 text-sm outline-none focus:border-ring"
          >
            <option value="custom" disabled>
              Custom
            </option>
            {options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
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

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-10 rounded-full transition-colors ${
          checked ? "bg-[var(--lens-accent)]" : "bg-secondary"
        }`}
      >
        <span
          className={`absolute left-0 top-1 size-4 rounded-full bg-white transition-transform ${
            checked ? "translate-x-5" : "translate-x-1"
          }`}
        />
      </button>
    </SettingRow>
  );
}

function TextInputRow({
  label,
  hint,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <Input
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 w-72 rounded-lg text-sm"
      />
    </SettingRow>
  );
}

function SliderRow({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <SettingRow label={label}>
      <div className="flex w-52 items-center gap-3">
        <input
          type="range"
          min={min}
          max={max}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
          className="h-2 flex-1 accent-[var(--lens-accent)]"
        />
        <span className="w-8 text-right text-sm tabular-nums">{value}</span>
      </div>
    </SettingRow>
  );
}

function FontSizeRow({
  label,
  hint,
  value,
  min,
  max,
  suffix,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  suffix: string;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commit = (raw: string) => {
    const next = Number(raw);
    if (!Number.isFinite(next)) return;
    onChange(Math.min(max, Math.max(min, next)));
  };

  return (
    <SettingRow label={label} hint={hint}>
      <div className="flex items-center gap-2">
        <Input
          type="number"
          value={draft}
          min={min}
          max={max}
          onChange={(event) => {
            const raw = event.target.value;
            setDraft(raw);
            if (raw !== "") commit(raw);
          }}
          onBlur={() => {
            if (draft === "") {
              setDraft(String(value));
              return;
            }
            commit(draft);
          }}
          className="h-8 w-20 rounded-lg text-center"
        />
        <span className="text-sm text-muted-foreground">{suffix}</span>
      </div>
    </SettingRow>
  );
}

function SettingRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-2">
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        {hint && <div className="mt-1 text-sm text-muted-foreground">{hint}</div>}
      </div>
      {children}
    </div>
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
  return luminance > 0.58 ? "#111111" : "#ffffff";
}
