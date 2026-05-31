import {
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  ChevronDown,
  Search,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
} from "@/ui/design/primitives";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import type { ProfileManagerPort } from "@/ports";
import type { ProviderGroup } from "@/lib/types";
import { formatAuxVariableValue } from "../overseerTemplates";

export function AuxReadoutRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-2">
      <div className="min-w-0 text-sm text-muted-foreground">{label}</div>
      <div className="max-w-[22rem] truncate text-sm text-foreground">{value}</div>
    </div>
  );
}

export function AuxSectionPill({
  active,
  label,
  suffix,
}: {
  active?: boolean;
  label: string;
  suffix: string;
}) {
  return (
    <div
      className={`flex items-center justify-between gap-3 rounded-md px-3 py-2 text-sm ${
        active ? "bg-secondary text-foreground" : "text-muted-foreground"
      }`}
    >
      <span className="truncate">{label}</span>
      <span className="font-mono text-xs text-muted-foreground">{suffix}</span>
    </div>
  );
}

export function AuxPreviewBubble({
  children,
  label,
  tone,
}: {
  children: ReactNode;
  label: string;
  tone: "worker" | "ingress" | "thought";
}) {
  const toneClass =
    tone === "ingress"
      ? "border-sky-500/50 bg-sky-950/25 text-sky-50"
      : tone === "thought"
        ? "border-amber-500/50 bg-amber-950/25 text-amber-50"
        : "border-border bg-secondary/40 text-foreground";
  const labelClass =
    tone === "ingress"
      ? "text-sky-300"
      : tone === "thought"
        ? "text-amber-300"
        : "text-muted-foreground";
  return (
    <div className={`rounded-lg border px-3 py-3 text-sm leading-6 ${toneClass}`}>
      <div className={`mb-2 font-mono text-[10px] uppercase tracking-[0.16em] ${labelClass}`}>
        {label}
      </div>
      {children}
    </div>
  );
}

export function AuxVariable({
  description,
  name,
  value,
}: {
  description: string;
  name: string;
  value?: unknown;
}) {
  return (
    <div>
      <code className="font-mono text-xs text-amber-300">{name}</code>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p>
      {value === undefined || value === null ? null : (
        <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground/80">
          {formatAuxVariableValue(value)}
        </p>
      )}
    </div>
  );
}

export function AuxTextRow({
  disabled,
  hint,
  label,
  onChange,
  placeholder,
  value,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  onChange: (value: string) => void;
  placeholder?: string;
  value: string;
}) {
  return (
    <AuxRow label={label} hint={hint}>
      <Input
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 w-72 rounded-lg text-sm"
      />
    </AuxRow>
  );
}

export function AuxModelSurfaceRow({
  disabled,
  hint,
  label,
  onChange,
  profileManager,
  value,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  onChange: (value: string) => void;
  profileManager: ProfileManagerPort;
  value: string;
}) {
  const [groups, setGroups] = useState<ProviderGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");

  const refreshModels = async () => {
    setLoading(true);
    try {
      const result = await profileManager.listProviders();
      setGroups(result.groups);
    } catch (error) {
      console.warn("[overseer-profile] failed to load model catalog", error);
      setGroups([]);
    } finally {
      setLoading(false);
    }
  };

  const normalizedQuery = query.trim().toLowerCase();
  const filteredGroups = useMemo(() => {
    if (!normalizedQuery) return groups;
    return groups
      .map((group) => ({
        ...group,
        models: group.models.filter((model) =>
          [group.provider, model.label, model.id]
            .join(" ")
            .toLowerCase()
            .includes(normalizedQuery),
        ),
      }))
      .filter((group) => group.models.length > 0);
  }, [groups, normalizedQuery]);

  const hasModels = groups.some((group) => group.models.length > 0);
  const hasMatchingModels = filteredGroups.some(
    (group) => group.models.length > 0,
  );
  const selectedLabel = value ? formatAuxModelSurfaceLabel(value) : "same as profile";

  return (
    <AuxRow label={label} hint={hint}>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) void refreshModels();
          else setQuery("");
        }}
      >
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            title={
              value
                ? `Use ${value} for this auxiliary.`
                : "Use the current profile model for this auxiliary."
            }
            className="flex h-9 w-72 max-w-full items-center justify-between gap-2 rounded-lg border bg-secondary px-3 text-left text-sm text-foreground outline-none hover:border-ring disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span className="flex min-w-0 items-center gap-2">
              {value ? (
                <ProviderLogo providerKey={value} size={14} />
              ) : (
                <span className="text-xs text-muted-foreground">default</span>
              )}
              <span className="truncate">{selectedLabel}</span>
            </span>
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-80 overflow-hidden p-1">
          <DropdownMenuCheckboxItem
            checked={!value}
            disabled={disabled}
            onCheckedChange={() => onChange("")}
          >
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-sm">same as profile</span>
              <span className="truncate text-[10px] text-muted-foreground">
                Inherit the active profile model
              </span>
            </span>
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <div
            className="relative mb-1"
            onKeyDown={(event) => {
              if (event.key !== "Escape") event.stopPropagation();
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search models"
              className="h-8 w-full rounded-md border border-border bg-secondary px-8 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear model search"
                title="Clear"
                onClick={() => setQuery("")}
                className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                ×
              </button>
            ) : null}
          </div>
          {loading ? <DropdownMenuItem disabled>Loading models...</DropdownMenuItem> : null}
          {!loading && !hasModels ? (
            <DropdownMenuItem disabled>No models available</DropdownMenuItem>
          ) : null}
          {!loading && hasModels && !hasMatchingModels ? (
            <DropdownMenuItem disabled>No matching models</DropdownMenuItem>
          ) : null}
          {!loading && hasMatchingModels ? (
            <div className="max-h-[12rem] overflow-y-auto pr-1">
              {filteredGroups.map((group, groupIndex) => {
                if (group.models.length === 0) return null;
                return (
                  <div key={group.provider}>
                    {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuLabel className="flex items-center gap-2 text-[11px] uppercase tracking-wide text-muted-foreground">
                      <ProviderLogo providerKey={group.provider} size={13} />
                      <span>{group.provider}</span>
                      {!group.available ? (
                        <span className="normal-case">(no key)</span>
                      ) : null}
                    </DropdownMenuLabel>
                    {group.models.map((model) => (
                      <DropdownMenuCheckboxItem
                        key={model.id}
                        checked={model.id === value}
                        disabled={disabled || !group.available}
                        onCheckedChange={() => onChange(model.id)}
                      >
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-sm">{model.label}</span>
                          <span className="truncate text-[10px] text-muted-foreground">
                            {model.id}
                          </span>
                        </span>
                      </DropdownMenuCheckboxItem>
                    ))}
                  </div>
                );
              })}
            </div>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </AuxRow>
  );
}

export function AuxSelectRow({
  disabled,
  hint,
  label,
  onChange,
  options,
  value,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  value: string;
}) {
  return (
    <AuxRow label={label} hint={hint}>
      <label className="relative flex h-9 w-72 max-w-full items-center">
        <select
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          className="h-9 w-full appearance-none rounded-lg border bg-secondary px-3 pr-9 text-sm outline-none focus:border-ring disabled:opacity-60"
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
      </label>
    </AuxRow>
  );
}

export function AuxNumberRow({
  disabled,
  hint,
  label,
  onChange,
  placeholder = "default",
  value,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  onChange: (value: number | null) => void;
  placeholder?: string;
  value: unknown;
}) {
  return (
    <AuxRow label={label} hint={hint}>
      <Input
        type="number"
        value={value == null ? "" : String(value)}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(event) => {
          const raw = event.target.value;
          if (raw === "") {
            onChange(null);
            return;
          }
          const parsed = Number.parseInt(raw, 10);
          if (!Number.isNaN(parsed)) onChange(parsed);
        }}
        className="h-9 w-72 rounded-lg text-sm"
      />
    </AuxRow>
  );
}

export function AuxTextareaRow({
  disabled,
  hint,
  label,
  minRows = 10,
  onChange,
  value,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  minRows?: number;
  onChange: (value: string) => void;
  value: string;
}) {
  return (
    <div className="grid gap-3 px-4 py-3">
      <div className="min-w-0">
        <div className="text-sm font-medium">{label}</div>
        {hint ? <div className="mt-1 text-sm text-muted-foreground">{hint}</div> : null}
      </div>
      <textarea
        value={value}
        disabled={disabled}
        spellCheck={false}
        rows={minRows}
        onChange={(event) => onChange(event.target.value)}
        className="w-full resize-y rounded-lg border bg-secondary px-3 py-3 font-mono text-sm leading-6 outline-none focus:border-ring disabled:opacity-60"
      />
    </div>
  );
}

function AuxRow({
  children,
  hint,
  label,
}: {
  children: ReactNode;
  hint?: string;
  label: string;
}) {
  return (
    <div className="grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-2">
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        {hint ? <div className="mt-1 text-sm text-muted-foreground">{hint}</div> : null}
      </div>
      {children}
    </div>
  );
}

function formatAuxModelSurfaceLabel(provider: string): string {
  return provider.split(":").pop() ?? provider;
}
