import { useEffect, useState, type KeyboardEvent } from "react";
import { ArrowUp, Glasses, Mic, Plus, Square } from "lucide-react";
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
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { getSubscriptionUsage, type SendMode, type UsageResult } from "@/lib/ipc";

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
  const [draft, setDraft] = useState("");

  const submit = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    await actions.send(text);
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
        <textarea
          rows={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          placeholder={ph}
          className="h-7 flex-1 resize-none border-0 bg-transparent text-sm leading-7 text-foreground outline-none placeholder:text-muted-foreground focus:ring-0"
        />
        <ModelChip />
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
        <ModelChip />
        <div className="flex-1" />
        <UsageRing />
        <ApiModeSelect />
        <span className="ml-1">{sendButton}</span>
      </div>
    </>
  );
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
    <DropdownMenu>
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
// breakdown. Hides entirely when the active provider isn't on an OAuth
// path.
function UsageRing() {
  const { snapshot } = useWorkspace();
  const episode = snapshot?.episode ?? 0;
  const [usage, setUsage] = useState<UsageResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const u = await getSubscriptionUsage();
        if (!cancelled) setUsage(u);
      } catch (e) {
        if (!cancelled) console.warn("[usage] fetch failed", e);
      }
    };
    refresh();
    const id = window.setInterval(refresh, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [episode]);

  if (!usage || !usage.available || usage.buckets.length === 0) return null;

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
          title={`Subscription utilization · ${topPct.toFixed(0)}%`}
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
        </div>
      </PopoverContent>
    </Popover>
  );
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
  acall: "async · full multi-turn tool loop (default)",
  call: "sync · full multi-turn tool loop",
  astream: "async stream · single provider call",
  stream: "sync stream · single provider call",
  events: "typed event stream",
};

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
