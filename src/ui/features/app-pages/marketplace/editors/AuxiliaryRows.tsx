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
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Input,
  Select,
  Textarea,
} from "@/ui/design/primitives";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import type { ProfileManagerPort } from "@/ports";
import type { ProviderGroup } from "@/lib/types";
import { formatAuxVariableValue } from "../overseerTemplates";

export function AuxReadoutRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="lens-market-readout-row">
      <div className="lens-market-readout-label">{label}</div>
      <div className="lens-market-readout-value">{value}</div>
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
      className="lens-market-aux-pill"
      data-active={active ? "true" : "false"}
    >
      <span className="lens-market-aux-pill-label">{label}</span>
      <span className="lens-market-aux-pill-suffix">{suffix}</span>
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
  return (
    <div className="lens-market-preview-bubble" data-tone={tone}>
      <div className="lens-market-preview-label" data-tone={tone}>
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
      <code className="lens-market-var-name">{name}</code>
      <p className="lens-market-var-desc">{description}</p>
      {value === undefined || value === null ? null : (
        <p className="lens-market-var-value">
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
        className="lens-market-aux-input"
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
          <Button
            type="button"
            disabled={disabled}
            variant="secondary"
            title={
              value
                ? `Use ${value} for this auxiliary.`
                : "Use the current profile model for this auxiliary."
            }
            className="lens-market-aux-model-btn"
          >
            <span className="u-row u-min-w-0 u-gap-2">
              {value ? (
                <ProviderLogo providerKey={value} size={14} />
              ) : (
                <span className="lens-market-aux-model-default">default</span>
              )}
              <span className="u-truncate">{selectedLabel}</span>
            </span>
            <ChevronDown className="lens-market-aux-model-chevron" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="lens-market-aux-model-menu">
          <DropdownMenuCheckboxItem
            checked={!value}
            disabled={disabled}
            onCheckedChange={() => onChange("")}
          >
            <span className="lens-market-aux-model-option">
              <span className="lens-market-aux-model-opt-label">same as profile</span>
              <span className="lens-market-aux-model-opt-sub">
                Inherit the active profile model
              </span>
            </span>
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <div
            className="lens-market-aux-model-search"
            onKeyDown={(event) => {
              if (event.key !== "Escape") event.stopPropagation();
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            <Search className="lens-market-aux-model-search-icon" />
            <Input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search models"
              className="lens-market-aux-model-search-input"
            />
            {query ? (
              <IconButton
                type="button"
                aria-label="Clear model search"
                title="Clear"
                variant="ghost"
                size="icon-xs"
                onClick={() => setQuery("")}
                className="lens-market-aux-model-clear"
              >
                ×
              </IconButton>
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
            <div className="lens-market-aux-model-list">
              {filteredGroups.map((group, groupIndex) => {
                if (group.models.length === 0) return null;
                return (
                  <div key={group.provider}>
                    {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuLabel className="lens-market-aux-model-group">
                      <ProviderLogo providerKey={group.provider} size={13} />
                      <span>{group.provider}</span>
                      {!group.available ? (
                        <span>(no key)</span>
                      ) : null}
                    </DropdownMenuLabel>
                    {group.models.map((model) => (
                      <DropdownMenuCheckboxItem
                        key={model.id}
                        checked={model.id === value}
                        disabled={disabled || !group.available}
                        onCheckedChange={() => onChange(model.id)}
                      >
                        <span className="lens-market-aux-model-option">
                          <span className="lens-market-aux-model-opt-label">{model.label}</span>
                          <span className="lens-market-aux-model-opt-sub">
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
      <label className="lens-market-aux-select-wrap">
        <Select
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          className="lens-market-aux-select-input"
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </Select>
        <ChevronDown className="lens-market-aux-select-chevron" />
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
        className="lens-market-aux-input"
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
    <div className="lens-market-aux-textarea-row">
      <div className="u-min-w-0">
        <div className="lens-market-aux-textarea-label">{label}</div>
        {hint ? <div className="lens-market-aux-textarea-hint">{hint}</div> : null}
      </div>
      <Textarea
        value={value}
        disabled={disabled}
        spellCheck={false}
        rows={minRows}
        onChange={(event) => onChange(event.target.value)}
        className="lens-market-aux-textarea"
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
    <div className="lens-market-aux-row">
      <div className="u-min-w-0">
        <div className="lens-market-aux-row-label">{label}</div>
        {hint ? <div className="lens-market-aux-row-hint">{hint}</div> : null}
      </div>
      {children}
    </div>
  );
}

function formatAuxModelSurfaceLabel(provider: string): string {
  return provider.split(":").pop() ?? provider;
}
