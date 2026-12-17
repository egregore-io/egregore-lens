// T-1758: the Silence menu on a status banner and the silenced-banner dot in
// the chat header (desktop frame row and phone head).
import { useMemo, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives/overlays";
import type { SurfaceHeaderItem } from "@/ui/workbench/frame/surfaceHeader";
import {
  BANNER_KIND_LABELS,
  useBannerSilenceStore,
  useBannerSilences,
  useSilencedBannersFor,
  type BannerSilence,
  type BannerSilenceMode,
  type SilenceableBannerKind,
  type SilencedBannerEntry,
} from "../bannerSilence";

const SILENCE_OPTIONS: ReadonlyArray<{ mode: BannerSilenceMode; label: string }> = [
  { mode: "until-change", label: "Until it changes" },
  { mode: "hour", label: "For 1 hour" },
  { mode: "today", label: "For today" },
];

/** "Silence ▾" beside a status banner's Dismiss. */
export function SilenceBannerMenu({
  kind,
  signature,
}: {
  kind: SilenceableBannerKind;
  signature: string;
}) {
  const label = BANNER_KIND_LABELS[kind];
  const store = useBannerSilenceStore();
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="nx-banner-silence"
          aria-label={`Silence ${label.toLowerCase()} in every chat`}
          data-testid="nexus-banner-silence"
          data-kind={kind}
        >
          Silence
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="nx-banner-silence-menu" data-testid="nexus-banner-silence-menu">
        {SILENCE_OPTIONS.map((option) => (
          <DropdownMenuItem
            key={option.mode}
            data-silence-mode={option.mode}
            onSelect={() => store.silence(kind, option.mode, signature)}
          >
            {option.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function silenceDescription(silence: BannerSilence | undefined): string {
  if (!silence) return "Silenced";
  if (silence.mode === "until-change") return "Silenced until it changes";
  const until = silence.until ? new Date(silence.until) : null;
  const time = until
    ? until.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : "";
  return silence.mode === "today" ? "Silenced for today" : `Silenced until ${time}`;
}

export function silencedDotLabel(entries: readonly SilencedBannerEntry[]): string {
  return entries.map((entry) => `${BANNER_KIND_LABELS[entry.kind]} (silenced)`).join(", ");
}

/** The small status dot a silenced banner leaves in the header. */
export function SilencedBannersDot({ entries }: { entries: readonly SilencedBannerEntry[] }) {
  const silences = useBannerSilences();
  const store = useBannerSilenceStore();
  const [open, setOpen] = useState(false);
  if (!entries.length) return null;
  const label = silencedDotLabel(entries);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="nx-silenced-dot"
          aria-label={label}
          title={label}
          data-testid="nexus-silenced-banner-dot"
        >
          <span className="nx-silenced-dot-mark" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="nx-silenced-popover"
        data-testid="nexus-silenced-banner-popover"
        aria-label="Silenced status"
      >
        {entries.map((entry) => (
          <div key={entry.kind} className="nx-silenced-entry" data-kind={entry.kind}>
            <div className="nx-silenced-entry-text">
              <span className="nx-silenced-entry-message">{entry.message}</span>
              <span className="nx-silenced-entry-state">{silenceDescription(silences[entry.kind])}</span>
            </div>
            <button
              type="button"
              className="nx-silenced-unsilence"
              data-testid="nexus-banner-unsilence"
              onClick={() => {
                store.unsilence(entry.kind);
                if (entries.length <= 1) setOpen(false);
              }}
            >
              Unsilence
            </button>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** The header item for the frame's silenced banners, or null when none. */
export function useSilencedBannerHeaderItem(frameKey: string | null): SurfaceHeaderItem | null {
  const entries = useSilencedBannersFor(frameKey);
  return useMemo(() => entries.length ? {
    id: "silenced-banners",
    label: silencedDotLabel(entries),
    kind: "item",
    display: "icon",
    phone: true,
    content: <SilencedBannersDot entries={entries} />,
  } satisfies SurfaceHeaderItem : null, [entries]);
}

/** Append the silenced-banner item to a frame declaration's items. */
export function withSilencedBannerItem<T extends { items?: readonly SurfaceHeaderItem[] }>(
  decl: T | null,
  item: SurfaceHeaderItem | null,
): T | null {
  if (!decl || !item) return decl;
  return { ...decl, items: [...(decl.items ?? []), item] };
}
