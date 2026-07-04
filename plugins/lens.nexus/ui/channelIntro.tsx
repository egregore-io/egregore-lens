// The channel intro hero (#39): the first row of every thread transcript —
// `#` glyph tile, channel name, "The start of #<name>." Registered as a
// PLUGIN render kind through the chat render registry (the #33 extension
// point), so core names no nexus row kinds and no core transcript slot is
// needed. Member count joins the line when the roster lands (#41).
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";

export const NEXUS_CHANNEL_INTRO_KIND = "channel_intro";

function channelFromMetadata(
  metadata: Record<string, unknown> | undefined,
): string | null {
  const channel = metadata?.channel;
  return typeof channel === "string" && channel.trim() ? channel : null;
}

export function ChannelIntroTurn({ metadata }: SpecialChatRowRendererProps) {
  const channel = channelFromMetadata(metadata);
  if (!channel) return null;
  return (
    <div className="nx-channel-intro" data-testid="channel-intro">
      <div className="nx-channel-intro-glyph" aria-hidden="true">
        #
      </div>
      <div className="nx-channel-intro-name">#{channel}</div>
      <div className="nx-channel-intro-sub">
        The start of #{channel}. Everything this channel has seen starts here.
      </div>
    </div>
  );
}
