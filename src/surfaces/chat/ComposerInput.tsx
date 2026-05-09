import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowUp,
  Glasses,
  Mic,
  Plus,
  Square,
  SquareTerminal,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ProviderLogo } from "@/components/ProviderLogo";
import { useWorkspace, type ReasoningEffort } from "@/workspace/WorkspaceProvider";
import { getSubscriptionUsage, type SendMode, type UsageResult } from "@/lib/ipc";
import { useLayoutMax } from "@/shell/LayoutMaxContext";

// Shared composer body. Two presentations:
//   - default: stacked — multi-line textarea + chrome row underneath. Used
//     by the docked Composer surface.
//   - slim:    single-row pill — + | input | model · mic · send. Used by
//     the FloatingComposer overlay where vertical space is precious.

export function ComposerInput({
  placeholder,
  slim = false,
}: {
  placeholder?: string;
  slim?: boolean;
}) {
  const { inFlight, ready, actions } = useWorkspace();
  const { dockOpen, toggleDock } = useLayoutMax();
  const [draft, setDraft] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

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
    });
    if (!text) {
      await actions.sendQueuedNow();
      return;
    }
    setDraft("");
    await actions.send(text);
  };

  const openShell = () => {
    if (!dockOpen) toggleDock();

    const activate = () => {
      window.dispatchEvent(
        new CustomEvent("lens:activate-surface", { detail: { surfaceId: "shell" } }),
      );
    };
    activate();
    window.requestAnimationFrame(activate);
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

  const sendButton = inFlight ? (
    <button
      type="button"
      title="Stop the running turn"
      aria-label="Stop"
      onClick={() => actions.stop()}
      className="flex size-7 items-center justify-center rounded-full bg-secondary text-foreground hover:bg-secondary/80"
    >
      <Square className="size-3" />
    </button>
  ) : (
    <button
      type="button"
      title="Send"
      aria-label="Send"
      onClick={submit}
      disabled={!ready || !draft.trim()}
      className="flex size-7 items-center justify-center rounded-full bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
    >
      <ArrowUp className="size-3.5" />
    </button>
  );

  if (slim) {
    return (
      <div className="flex h-9 w-full items-center gap-1.5">
        <ChromeChip title="Attach (coming soon)" disabled iconOnly>
          <Plus className="size-3.5" />
        </ChromeChip>
        <ChromeChip title="Open shell" onClick={openShell} iconOnly>
          <SquareTerminal className="size-3.5" />
        </ChromeChip>
        <textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          placeholder={ph}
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
      <textarea
        ref={textareaRef}
        rows={2}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKey}
        placeholder={ph}
        className="min-h-14 resize-none border-0 bg-transparent px-1.5 pt-1 text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus:ring-0"
      />
      <div className="flex items-center gap-1.5">
        <ChromeChip title="Attach (coming soon)" disabled iconOnly>
          +
        </ChromeChip>
        <ChromeChip title="Open shell" onClick={openShell} iconOnly>
          <SquareTerminal className="size-3.5" />
        </ChromeChip>
        <ModelChip />
        <div className="flex-1" />
        <UsageRing />
        <ReasoningEffortSelect />
        <ApiModeSelect />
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
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className={`flex h-7 items-center gap-1.5 rounded-md text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50 ${
        iconOnly ? "w-7 justify-center px-0" : "px-2"
      }`}
    >
      {children}
    </button>
  );
}

// Active-profile pill. Click → dropdown with every profile; selecting a
// profile applies it (parameterized new_session).
function ModelChip() {
  const { activeProfile, profiles, actions } = useWorkspace();
  const provider = activeProfile?.bundle.provider ?? null;
  const label = provider ? formatModelLabel(provider) : "—";
  const activeId = activeProfile?.profile_id ?? null;

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) void actions.refreshProfiles();
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={
            provider
              ? `Running ${provider}. Click to switch profile.`
              : "No active profile. Click to pick one."
          }
          className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {provider ? (
            <ProviderLogo providerKey={provider} size={14} />
          ) : (
            <span aria-hidden>◆</span>
          )}
          <span>{label}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56">
        {profiles.length === 0 && (
          <DropdownMenuItem disabled>No profiles</DropdownMenuItem>
        )}
        {profiles.map((p) => (
          <DropdownMenuCheckboxItem
            key={p.id}
            checked={p.id === activeId}
            onCheckedChange={() => {
              if (p.id !== activeId) actions.switchProfile(p.id);
            }}
          >
            <div className="flex items-center gap-2">
              <ProviderLogo providerKey={p.provider} size={14} />
              <div className="flex flex-col">
                <span>{p.name}</span>
                <span className="text-[10px] text-muted-foreground">
                  {p.provider}
                </span>
              </div>
            </div>
          </DropdownMenuCheckboxItem>
        ))}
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
  const { activeProfile, snapshot } = useWorkspace();
  const episode = snapshot?.episode ?? 0;
  const providerId = activeProfile?.bundle.provider ?? "";
  const [usageState, setUsageState] = useState<UsageDisplayState | null>(null);

  useEffect(() => {
    let cancelled = false;
    const cached = readCachedUsage(providerId);
    setUsageState(cached);

    if (!providerId) {
      return () => {
        cancelled = true;
      };
    }

    const refresh = async () => {
      try {
        const u = await getSubscriptionUsage();
        if (cancelled) return;
        if (isDisplayableUsage(u)) {
          const next = writeCachedUsage(providerId, u);
          setUsageState(next);
          return;
        }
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
  }, [episode, providerId]);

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
        <button
          type="button"
          title={`Subscription utilization · ${topPct.toFixed(0)}%${
            usageState.cached ? " · cached" : ""
          }`}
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
        </button>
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
  usage: UsageResult;
  cachedAt: string;
  cached: boolean;
  error?: string | null;
}

interface UsageCachePayload {
  providerId: string;
  cachedAt: string;
  usage: UsageResult;
}

const USAGE_CACHE_PREFIX = "lens.subscription_usage.";

function isDisplayableUsage(usage: UsageResult): boolean {
  return usage.available && usage.buckets.length > 0;
}

function usageCacheKey(providerId: string): string | null {
  return providerId ? `${USAGE_CACHE_PREFIX}${encodeURIComponent(providerId)}` : null;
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
  usage: UsageResult,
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

const API_MODE_HINTS: Record<SendMode, string> = {
  call: "events · async full turn",
  stream: "events · async token stream",
};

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
  const { reasoningEffort, inFlight, actions } = useWorkspace();
  const selected = REASONING_OPTIONS.find((option) => option.value === reasoningEffort);
  return (
    <label
      className="flex h-7 items-center rounded-md text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      title={`Thinking budget · ${selected?.hint ?? reasoningEffort}`}
    >
      <select
        value={reasoningEffort}
        disabled={inFlight}
        onChange={(e) => {
          void actions.setReasoningEffort(e.target.value as ReasoningEffort);
        }}
        className="h-7 max-w-28 cursor-pointer appearance-none bg-transparent px-2 outline-none disabled:cursor-not-allowed disabled:opacity-60"
      >
        {REASONING_OPTIONS.map((option) => (
          <option key={option.value} value={option.value} title={option.hint}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function ApiModeSelect() {
  const { apiMode, inFlight, actions } = useWorkspace();
  return (
    <label
      className="flex h-7 items-center rounded-md text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      title={`API mode · ${API_MODE_HINTS[apiMode]}`}
    >
      <select
        value={apiMode}
        disabled={inFlight}
        onChange={(e) => actions.setApiMode(e.target.value as SendMode)}
        className="h-7 cursor-pointer appearance-none bg-transparent px-2 outline-none disabled:cursor-not-allowed disabled:opacity-60"
      >
        {(Object.keys(API_MODE_HINTS) as SendMode[]).map((m) => (
          <option key={m} value={m} title={API_MODE_HINTS[m]}>
            {m}
          </option>
        ))}
      </select>
    </label>
  );
}
