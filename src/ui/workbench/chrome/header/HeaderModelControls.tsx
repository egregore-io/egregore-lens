import { ChevronDown, ListEnd, Play } from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
} from "@/ui/design/primitives";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import { useProfilePort } from "@/stores/ai/profiles";
import { useChatPort } from "@/stores/session/sessions";
import type { SendMode } from "@/ports";
import { cn } from "@/lib/utils";

type HeaderConversationControlsProps = {
  canContinueSession: boolean;
  hidden?: boolean;
  onContinueSession: () => void;
};

export function HeaderConversationControls({
  canContinueSession,
  hidden = false,
  onContinueSession,
}: HeaderConversationControlsProps) {
  return (
    <div
      className={`lens-header-pill-group lens-header-model-group pointer-events-auto mr-3 min-w-0 shrink items-center gap-1 overflow-hidden ${
        hidden ? "hidden" : "flex"
      }`}
    >
      <IconButton
        type="button"
        title={
          canContinueSession
            ? "Continue interrupted turn"
            : "No interrupted turn to continue"
        }
        disabled={!canContinueSession}
        variant="ghost"
        size="icon-xs"
        onClick={onContinueSession}
        className="lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
      >
        <Play className="size-3.5" />
      </IconButton>

      <HeaderProjectionModeButton />
      <ModelChip />
      <HeaderApiModeSelect />
    </div>
  );
}

function ModelChip() {
  const profilePort = useProfilePort();
  const { activeProfile, profiles } = profilePort;
  const provider = activeProfile?.bundle.provider ?? null;
  const label = activeProfile?.bundle.name || activeProfile?.profile_id || "-";
  const activeId = activeProfile?.profile_id ?? null;

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) void profilePort.refreshProfiles();
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          title={
            activeProfile
              ? `Profile: ${label}${provider ? ` · ${provider}` : ""}. Switching changes scaffolds and settings too.`
              : "No active profile. Click to pick one."
          }
          variant="ghost"
          size="xs"
          className="lens-header-chip flex h-6 min-w-0 max-w-[220px] items-center gap-1.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <span className="shrink-0 text-[10px] uppercase tracking-wide opacity-60">
            Profile
          </span>
          {provider ? (
            <ProviderLogo providerKey={provider} size={14} />
          ) : (
            <span className="flex size-3.5 items-center justify-center text-foreground">
              ◆
            </span>
          )}
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-64">
        {profiles.length === 0 && (
          <DropdownMenuItem disabled>No profiles</DropdownMenuItem>
        )}
        {profiles.map((profile) => (
          <DropdownMenuCheckboxItem
            key={profile.id}
            checked={profile.id === activeId}
            onCheckedChange={() => {
              if (profile.id !== activeId)
                void profilePort.switchProfile(profile.id);
            }}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex size-4 shrink-0 items-center justify-center">
                <ProviderLogo providerKey={profile.provider} size={14} />
              </span>
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-sm">{profile.name}</span>
                <span className="truncate text-[10px] text-muted-foreground">
                  {profile.provider || "No model selected"}
                </span>
              </span>
            </div>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const API_MODE_HINTS: Record<SendMode, string> = {
  call: "events · async full turn",
  stream: "events · async full turn · tool-safe",
};

function HeaderApiModeSelect() {
  const chat = useChatPort();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          disabled={chat.inFlight}
          variant="ghost"
          size="xs"
          className="lens-header-select flex h-6 w-[4.4rem] shrink-0 items-center justify-center gap-1 overflow-hidden rounded-md border border-transparent bg-transparent px-1.5 text-[11px] text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
          title={`API mode · ${API_MODE_HINTS[chat.apiMode]}`}
        >
          <span>{chat.apiMode}</span>
          <ChevronDown className="size-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        {(Object.keys(API_MODE_HINTS) as SendMode[]).map((mode) => (
          <DropdownMenuCheckboxItem
            key={mode}
            checked={mode === chat.apiMode}
            disabled={chat.inFlight}
            onCheckedChange={() => {
              if (mode !== chat.apiMode) void chat.setApiMode(mode);
            }}
            title={API_MODE_HINTS[mode]}
          >
            {mode}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function HeaderProjectionModeButton() {
  const chat = useChatPort();
  const showingCurrentHead = chat.chatProjectionMode === "current_surface";
  const nextMode = showingCurrentHead ? "activity_surface" : "current_surface";

  return (
    <IconButton
      type="button"
      title={
        showingCurrentHead
          ? "Showing current head projection. Click to show activity projection."
          : "Show current head projection"
      }
      aria-pressed={showingCurrentHead}
      disabled={!chat.sessionId || chat.chatHydrationStatus === "pact"}
      variant="ghost"
      size="icon-xs"
      onClick={() => chat.setChatProjectionMode(nextMode)}
      className={cn(
        "lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40",
        showingCurrentHead && "bg-accent text-foreground",
      )}
    >
      <ListEnd className="size-3.5" />
    </IconButton>
  );
}
