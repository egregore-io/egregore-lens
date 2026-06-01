import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowUp,
  ChevronDown,
  Glasses,
  Mic,
  Plus,
  Search,
  Square,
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
} from "@/ui/design/primitives";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  Textarea,
} from "@/ui/design/primitives";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import type { ProviderUsageResult } from "@/ports";
import type { ProviderGroup } from "@/lib/types";
import { useProviderPort } from "@/stores/ai/providers";
import { useChatPort } from "@/stores/session/sessions";
import type { ReasoningEffort } from "@/ports";

// Shared composer body. Two presentations:
//   - default: stacked — multi-line textarea + chrome row underneath. Used
//     by the docked Composer surface.
  //   - slim:    single-row pill — + | input | model · mic · send. Used by
  //     the floating chat overlay where vertical space is precious.

export function ComposerInput({
  autoFocus = false,
  disabled = false,
  value,
  onChange,
  onSubmit,
  placeholder,
  slim = false,
  submitLabel = "Send",
}: {
  autoFocus?: boolean;
  disabled?: boolean;
  value?: string;
  onChange?: (value: string) => void;
  onSubmit?: (text: string) => void | Promise<void>;
  placeholder?: string;
  slim?: boolean;
  submitLabel?: string;
}) {
  const chat = useChatPort();
  const { inFlight, ready } = chat;
  const controlled = value !== undefined;
  const [internalDraft, setInternalDraft] = useState("");
  const draft = controlled ? value : internalDraft;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const setDraft = useCallback(
    (next: string) => {
      if (!controlled) setInternalDraft(next);
      onChange?.(next);
    },
    [controlled, onChange],
  );

  useEffect(() => {
    if (!autoFocus) return;
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
  }, [autoFocus]);

  useEffect(() => {
    const focusComposer = () => {
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    };
    const setComposerDraft = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const text = event.detail?.text;
      if (typeof text !== "string") return;
      setDraft(text);
      window.requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        textarea.focus();
        textarea.setSelectionRange(text.length, text.length);
      });
    };
    window.addEventListener("lens:composer-focus", focusComposer);
    window.addEventListener("lens:composer-set-draft", setComposerDraft);
    return () => {
      window.removeEventListener("lens:composer-focus", focusComposer);
      window.removeEventListener("lens:composer-set-draft", setComposerDraft);
    };
  }, []);

  const submit = async () => {
    const text = draft.trim();
    traceComposer("submit", {
      hasText: Boolean(text),
      inFlight,
      ready,
      customSubmit: Boolean(onSubmit),
    });
    if (disabled) return;
    if (onSubmit) {
      if (!text) return;
      setDraft("");
      await onSubmit(text);
      return;
    }
    if (!text) {
      await chat.sendQueuedMessages();
      return;
    }
    setDraft("");
    await chat.sendMessage({ text });
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const ph =
    placeholder ??
    (inFlight ? "Type to queue for after current turn…" : "Message Lens…");
  const submitDisabled = disabled || (onSubmit ? !draft.trim() : !ready || !draft.trim());

  const sendButton = !onSubmit && inFlight ? (
    <IconButton
      type="button"
      title="Stop the running turn"
      aria-label="Stop"
      variant="secondary"
      size="icon-sm"
      onClick={() => chat.stop()}
      className="lens-composer-action flex size-7 items-center justify-center rounded-full"
    >
      <Square className="size-3" />
    </IconButton>
  ) : (
    <IconButton
      type="button"
      title={submitLabel}
      aria-label={submitLabel}
      variant="primary"
      size="icon-sm"
      onClick={submit}
      disabled={submitDisabled}
      className="lens-composer-action flex size-7 items-center justify-center rounded-full disabled:opacity-40"
    >
      <ArrowUp className="size-3.5" />
    </IconButton>
  );

  if (slim) {
    return (
      <div className="flex h-9 w-full items-center gap-1.5">
        <ChromeChip title="Attach (coming soon)" disabled iconOnly>
          <Plus className="size-3.5" />
        </ChromeChip>
        <Textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          placeholder={ph}
          disabled={disabled}
          className="h-7 flex-1 resize-none border-0 bg-transparent text-sm leading-7 text-foreground outline-none placeholder:text-muted-foreground focus:ring-0"
        />
        <ModelChip />
        <ReasoningEffortSelect />
        <ChromeChip title="Visualize (coming soon)" disabled iconOnly>
          <Glasses className="size-3.5" />
        </ChromeChip>
        <ChromeChip title="Voice (coming soon)" disabled iconOnly>
          <Mic className="size-3.5" />
        </ChromeChip>
        {sendButton}
      </div>
    );
  }

  return (
    <>
      <Textarea
        ref={textareaRef}
        rows={2}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKey}
        placeholder={ph}
        disabled={disabled}
        className="min-h-14 resize-none border-0 bg-transparent px-1.5 pt-1 text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus:ring-0"
      />
      <div className="flex items-center gap-1.5">
        <ChromeChip title="Attach (coming soon)" disabled iconOnly>
          +
        </ChromeChip>
        <ModelChip />
        <div className="flex-1" />
        <UsageRing />
        <ReasoningEffortSelect />
        <span className="ml-1">{sendButton}</span>
      </div>
    </>
  );
}

function traceComposer(message: string, details?: Record<string, unknown>) {
  const debugWindow = window as typeof window & {
    __lensDevTrace?: (level: string, message: string, details?: unknown) => void;
  };
  debugWindow.__lensDevTrace?.("composer", message, details);
}

function ChromeChip({
  children,
  title,
  disabled,
  iconOnly,
  onClick,
}: {
  children: React.ReactNode;
  title: string;
  disabled?: boolean;
  iconOnly?: boolean;
  onClick?: () => void;
}) {
  return (
    <Button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      variant="ghost"
      size={iconOnly ? "icon-sm" : "sm"}
      className={`lens-composer-control flex h-7 items-center gap-1.5 rounded-md text-xs text-muted-foreground disabled:opacity-50 ${
        iconOnly ? "w-7 justify-center px-0" : "px-2"
      }`}
    >
      {children}
    </Button>
  );
}

// Composer model pill. Profiles stay in the header/settings; this only
// swaps the provider/model used by the current chat profile.
function ModelChip() {
  const chat = useChatPort();
  const providerPort = useProviderPort();
  const { activeModel, activeProfile, inFlight } = chat;
  const provider = activeProfile?.bundle.provider ?? null;
  const reasoningEffort = activeModel?.reasoningEffort ?? "auto";
  const label = provider ? formatModelLabel(provider) : "—";
  const [groups, setGroups] = useState<ProviderGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");

  const refreshModels = async () => {
    setLoading(true);
    try {
      const result = await providerPort.listProviders();
      setGroups(result.groups);
    } catch (error) {
      console.warn("[models] failed to load provider catalog", error);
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
          [
            group.provider,
            model.label,
            model.id,
          ]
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

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) void refreshModels();
        else setQuery("");
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          title={
            provider
              ? `Running ${provider}. Click to switch model.`
              : "No model selected. Click to pick one."
          }
          variant="ghost"
          size="sm"
          className="lens-composer-control flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground"
        >
          {provider ? (
            <ProviderLogo providerKey={provider} size={14} />
          ) : (
            <span aria-hidden>◆</span>
          )}
          <span>{label}</span>
          <ChevronDown className="size-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="min-w-80 overflow-hidden p-1"
      >
        <div
          className="relative mb-1"
          onKeyDown={(event) => {
            if (event.key !== "Escape") event.stopPropagation();
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models"
            className="h-8 w-full rounded-md border border-border bg-secondary px-8 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
          />
          {query && (
            <IconButton
              type="button"
              aria-label="Clear model search"
              title="Clear"
              variant="ghost"
              size="icon-xs"
              onClick={() => setQuery("")}
              className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              ×
            </IconButton>
          )}
        </div>
        {loading && <DropdownMenuItem disabled>Loading models...</DropdownMenuItem>}
        {!loading && !hasModels && (
          <DropdownMenuItem disabled>No models available</DropdownMenuItem>
        )}
        {!loading && hasModels && !hasMatchingModels && (
          <DropdownMenuItem disabled>No matching models</DropdownMenuItem>
        )}
        {!loading && hasMatchingModels && (
          <div className="max-h-[12rem] overflow-y-auto pr-1">
            {filteredGroups.map((group, groupIndex) => {
              if (group.models.length === 0) return null;
              return (
                <div key={group.provider}>
                  {groupIndex > 0 && <DropdownMenuSeparator />}
                  <DropdownMenuLabel className="flex items-center gap-2 text-[11px] uppercase tracking-wide text-muted-foreground">
                    <ProviderLogo providerKey={group.provider} size={13} />
                    <span>{group.provider}</span>
                    {!group.available && (
                      <span className="normal-case">(no key)</span>
                    )}
                  </DropdownMenuLabel>
                  {group.models.map((model) => (
                    <DropdownMenuCheckboxItem
                      key={model.id}
                      checked={model.id === provider}
                      disabled={inFlight || !group.available}
                      onCheckedChange={() => {
                        if (model.id !== provider) {
                          void chat.setModel({
                            provider: model.id,
                            reasoningEffort,
                          });
                        }
                      }}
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
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function formatModelLabel(provider: string): string {
  return provider.split(":").pop() ?? provider;
}

// Real subscription utilization. Polls every 60s + on each turn
// (snapshot.episode change). Click opens a popover with the per-bucket
// breakdown. Last good result is cached per provider so transient backend
// unavailability doesn't make the button blink out.
function UsageRing() {
  const { activeProfile, snapshot } = useChatPort();
  const providerPort = useProviderPort();
  const episode = snapshot?.episode ?? 0;
  const providerId = activeProfile?.bundle.provider ?? "";
  const [usageState, setUsageState] = useState<UsageDisplayState | null>(null);

  useEffect(() => {
    let cancelled = false;

    if (!providerId) {
      setUsageState(null);
      return () => {
        cancelled = true;
      };
    }

    if (!isSubscriptionUsageProvider(providerId)) {
      clearCachedUsage(providerId);
      setUsageState(null);
      return () => {
        cancelled = true;
      };
    }

    const cached = readCachedUsage(providerId);
    setUsageState(cached);

    const refresh = async () => {
      try {
        const u = await providerPort.getSubscriptionUsage(providerId);
        if (cancelled) return;
        if (isDisplayableUsage(u) && usageMatchesProvider(providerId, u)) {
          const next = writeCachedUsage(providerId, u);
          setUsageState(next);
          return;
        }
        clearCachedUsage(providerId);
        setUsageState((prev) =>
          prev ? { ...prev, cached: true, error: u.error } : null,
        );
      } catch (e) {
        if (!cancelled) {
          console.warn("[usage] fetch failed", e);
          setUsageState((prev) =>
            prev ? { ...prev, cached: true, error: String(e) } : null,
          );
        }
      }
    };
    refresh();
    const id = window.setInterval(refresh, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [episode, providerId, providerPort]);

  if (!usageState) return null;

  const { usage } = usageState;
  const topPct = usage.buckets.reduce<number>((acc, b) => {
    const p = b.utilization_pct ?? 0;
    return p > acc ? p : acc;
  }, 0);
  const r = 6;
  const c = 2 * Math.PI * r;
  const offset = c - (Math.min(topPct, 100) / 100) * c;
  const ringColor =
    topPct >= 90
      ? "text-destructive"
      : topPct >= 70
        ? "text-amber-400"
        : "text-muted-foreground";

  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton
          type="button"
          title={`Subscription utilization · ${topPct.toFixed(0)}%${
            usageState.cached ? " · cached" : ""
          }`}
          variant="ghost"
          size="icon-sm"
          className={`flex size-7 items-center justify-center rounded hover:bg-accent ${ringColor} hover:text-foreground`}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
            <circle
              cx="8"
              cy="8"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              opacity="0.25"
            />
            <circle
              cx="8"
              cy="8"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeDasharray={c}
              strokeDashoffset={offset}
              transform="rotate(-90 8 8)"
            />
          </svg>
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72">
        <div className="flex flex-col gap-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-medium">{usage.plan ?? "Subscription"}</span>
            <span className="text-muted-foreground">{usage.provider}</span>
          </div>
          <div className="flex flex-col gap-1.5">
            {usage.buckets.map((b) => (
              <UsageBar
                key={b.label}
                label={b.label}
                pct={b.utilization_pct}
                resetsAt={b.resets_at}
              />
            ))}
          </div>
          {usage.fetched_at && (
            <div className="text-[10px] text-muted-foreground">
              fetched {new Date(usage.fetched_at).toLocaleTimeString()}
            </div>
          )}
          {usageState.cached && (
            <div className="text-[10px] text-muted-foreground">
              cached {new Date(usageState.cachedAt).toLocaleTimeString()}
            </div>
          )}
          {usageState.error && (
            <div className="text-[10px] text-muted-foreground">
              latest check failed: {usageState.error}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface UsageDisplayState {
  usage: ProviderUsageResult;
  cachedAt: string;
  cached: boolean;
  error?: string | null;
}

interface UsageCachePayload {
  providerId: string;
  cachedAt: string;
  usage: ProviderUsageResult;
}

const USAGE_CACHE_PREFIX = "lens.subscription_usage.";
const SUBSCRIPTION_USAGE_PROVIDERS = [
  "anthropic-oauth",
  "codex-oauth",
  "gemini-oauth",
] as const;

function usageProviderRoot(providerId: string | null | undefined): string {
  return (providerId ?? "").split(":", 1)[0];
}

function isSubscriptionUsageProvider(providerId: string): boolean {
  const root = usageProviderRoot(providerId);
  return SUBSCRIPTION_USAGE_PROVIDERS.some((provider) => provider === root);
}

function isDisplayableUsage(usage: ProviderUsageResult): boolean {
  return usage.available && usage.buckets.length > 0;
}

function usageMatchesProvider(
  providerId: string,
  usage: ProviderUsageResult,
): boolean {
  return usage.provider === usageProviderRoot(providerId);
}

function usageCacheKey(providerId: string): string | null {
  return providerId ? `${USAGE_CACHE_PREFIX}${encodeURIComponent(providerId)}` : null;
}

function clearCachedUsage(providerId: string): void {
  const key = usageCacheKey(providerId);
  if (!key) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Cache cleanup is best-effort.
  }
}

function readCachedUsage(providerId: string): UsageDisplayState | null {
  const key = usageCacheKey(providerId);
  if (!key) return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const cached = JSON.parse(raw) as Partial<UsageCachePayload>;
    if (
      cached.providerId !== providerId ||
      typeof cached.cachedAt !== "string" ||
      !cached.usage ||
      !isDisplayableUsage(cached.usage)
    ) {
      return null;
    }
    return {
      usage: cached.usage,
      cachedAt: cached.cachedAt,
      cached: true,
    };
  } catch {
    return null;
  }
}

function writeCachedUsage(
  providerId: string,
  usage: ProviderUsageResult,
): UsageDisplayState {
  const cachedAt = usage.fetched_at ?? new Date().toISOString();
  const state: UsageDisplayState = {
    usage,
    cachedAt,
    cached: false,
  };
  const key = usageCacheKey(providerId);
  if (!key) return state;
  try {
    const payload: UsageCachePayload = { providerId, cachedAt, usage };
    window.localStorage.setItem(key, JSON.stringify(payload));
  } catch {
    // Cache is a UI nicety; quota display should never fail because storage did.
  }
  return state;
}

function UsageBar({
  label,
  pct,
  resetsAt,
}: {
  label: string;
  pct: number | null;
  resetsAt: string | null;
}) {
  const value = pct ?? 0;
  const color =
    value >= 90
      ? "bg-destructive"
      : value >= 70
        ? "bg-amber-400"
        : "bg-foreground";
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-baseline justify-between text-[11px]">
        <span>{label}</span>
        <span className="text-muted-foreground">
          {pct == null ? "—" : `${value.toFixed(0)}%`}
        </span>
      </div>
      <div className="h-1 w-full rounded-full bg-secondary">
        <div
          className={`h-full rounded-full ${color}`}
          style={{ width: `${Math.min(value, 100)}%` }}
        />
      </div>
      {resetsAt && (
        <div className="text-[10px] text-muted-foreground">
          resets {new Date(resetsAt).toLocaleString()}
        </div>
      )}
    </div>
  );
}

const REASONING_OPTIONS: Array<{
  value: ReasoningEffort;
  label: string;
  hint: string;
}> = [
  { value: "auto", label: "Auto", hint: "Provider default thinking budget" },
  { value: "low", label: "Low", hint: "Lower reasoning budget" },
  { value: "medium", label: "Medium", hint: "Balanced reasoning budget" },
  { value: "high", label: "High", hint: "Higher reasoning budget" },
  { value: "xhigh", label: "Extra High", hint: "Maximum exposed reasoning budget" },
  { value: "minimal", label: "Minimal", hint: "Minimal reasoning where supported" },
  { value: "none", label: "None", hint: "Disable reasoning where supported" },
];

function ReasoningEffortSelect() {
  const chat = useChatPort();
  const { activeModel, inFlight } = chat;
  const provider = activeModel?.provider;
  const reasoningEffort = activeModel?.reasoningEffort ?? "auto";
  const selected = REASONING_OPTIONS.find((option) => option.value === reasoningEffort);
  const disabled = inFlight || !provider;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          disabled={disabled}
          variant="ghost"
          size="sm"
          className="lens-composer-control flex h-7 max-w-32 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground disabled:cursor-not-allowed disabled:opacity-60"
          title={`Thinking budget · ${selected?.hint ?? reasoningEffort}`}
        >
          <span className="truncate">{selected?.label ?? reasoningEffort}</span>
          <ChevronDown className="size-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-52">
        <DropdownMenuLabel>Reasoning</DropdownMenuLabel>
        {REASONING_OPTIONS.map((option) => (
          <DropdownMenuCheckboxItem
            key={option.value}
            checked={option.value === reasoningEffort}
            disabled={disabled}
            onCheckedChange={() => {
              if (!provider || option.value === reasoningEffort) return;
              void chat.setModel({
                provider,
                reasoningEffort: option.value,
              });
            }}
            title={option.hint}
          >
            {option.label}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
