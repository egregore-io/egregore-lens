import { humanDisplayName } from "@/lib/humanLabels";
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
import { selectableProfiles } from "@/stores/ai/profiles/backgroundProfiles";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import { useChatPort } from "@/stores/session/sessions";
import type { SendMode } from "@/ports";
import type { PaneContributionHeaderProps } from "@/ui/workbench/protocol";
import { HeaderBuiltInScaffoldsPill } from "./HeaderScaffoldControls";
import "./header-controls.css";

// The chat contribution's declared right-zone header items (see the
// HeaderRightControls contract on PaneContribution). Self-contained: reads
// session state from the ports instead of prop-drilling through AppHeader.
// `active` is false while a surface is maximized.
export function ChatHeaderRightControls({
  active,
}: PaneContributionHeaderProps) {
  const { activeSessionMeta, continueSession, inFlight, sessionId } =
    useSessionChromePort();
  const canContinueSession = Boolean(
    sessionId &&
      !inFlight &&
      !activeSessionMeta?.is_running &&
      activeSessionMeta?.awaiting_assistant,
  );
  const hidden = active === false;
  return (
    <>
      <HeaderConversationControls
        canContinueSession={canContinueSession}
        hidden={hidden}
        onContinueSession={() => {
          void continueSession();
        }}
      />
      <HeaderBuiltInScaffoldsPill hidden={hidden} />
    </>
  );
}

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
      className="lens-header-pill-group lens-header-model-group"
      data-hidden={hidden ? "true" : "false"}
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
        className="lens-header-button"
      >
        <Play className="lens-shell-glyph-sm" />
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
  // Background/system profiles (Action Board assistant, concierge, per-session
  // overlays) are not user-pickable — keep them out of the chat profile menu.
  const selectable = selectableProfiles(profiles);
  const provider = activeProfile?.bundle.provider ?? null;
  const label = activeProfile
    ? humanDisplayName(activeProfile.bundle.name, "Profile without a name", activeProfile.profile_id)
    : "-";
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
          className="lens-header-chip lens-header-profile-chip"
        >
          {provider ? (
            <ProviderLogo providerKey={provider} size={14} />
          ) : (
            <span className="lens-header-chip-fallback-glyph">
              ◆
            </span>
          )}
          <span className="u-min-w-0 u-flex-1 u-truncate">{label}</span>
          <ChevronDown className="lens-shell-glyph-xs u-shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="lens-header-menu-profiles">
        {selectable.length === 0 && (
          <DropdownMenuItem disabled>No profiles</DropdownMenuItem>
        )}
        {selectable.map((profile) => (
          <DropdownMenuCheckboxItem
            key={profile.id}
            checked={profile.id === activeId}
            onCheckedChange={() => {
              if (profile.id !== activeId)
                void profilePort.switchProfile(profile.id).catch(() => {});
            }}
          >
            <div className="u-row u-gap-2">
              <span className="u-center u-shrink-0 lens-shell-glyph-md">
                <ProviderLogo providerKey={profile.provider} size={14} />
              </span>
              <span className="u-stack">
                <span className="lens-header-menu-primary u-truncate">
                  {profile.name}
                </span>
                <span className="lens-header-menu-secondary u-truncate">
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
          className="lens-header-select lens-header-mode-select"
          title={`API mode · ${API_MODE_HINTS[chat.apiMode]}`}
        >
          <span>{chat.apiMode}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="lens-header-menu-modes">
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
      className="lens-header-button"
    >
      <ListEnd className="lens-shell-glyph-sm" />
    </IconButton>
  );
}
