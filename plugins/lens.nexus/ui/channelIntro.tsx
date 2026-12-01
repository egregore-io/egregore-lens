// The channel intro hero (#39): the first row of every thread transcript —
// `#` glyph tile, channel name, "The start of #<name>." Registered as a
// PLUGIN render kind through the chat render registry (the #33 extension
// point), so core names no nexus row kinds and no core transcript slot is
// needed. Member count joins the line when the roster lands (#41).
//
// CH-2 lives here too: the channel description renders as the hero sub-line
// (falling back to the wire's start-of-channel line) with an inline Edit →
// textarea flow. The hero is TRANSCRIPT CONTENT (wire T2): it scrolls with
// the messages — never a pinned overlay above them.
import { useEffect, useState } from "react";
import { isImeComposing, shouldSubmitComposerKey } from "@/ui/design/utils/composerKeys";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";

export const NEXUS_CHANNEL_INTRO_KIND = "channel_intro";

/** The slice of NexusUi the intro needs — kept narrow for tests. */
export type ChannelIntroUi = {
  threadDescription(name: string): Promise<string>;
  setThreadDescription(name: string, description: string): Promise<void>;
};

function channelFromMetadata(
  metadata: Record<string, unknown> | undefined,
): string | null {
  const channel = metadata?.channel;
  return typeof channel === "string" && channel.trim() ? channel : null;
}

function membersFromMetadata(
  metadata: Record<string, unknown> | undefined,
): number | null {
  const count = metadata?.membersCount;
  return typeof count === "number" && Number.isFinite(count) && count > 0
    ? count
    : null;
}

export function makeChannelIntroTurn(ui: ChannelIntroUi | null) {
  return function ChannelIntroTurn({ metadata }: SpecialChatRowRendererProps) {
    const readOnly = metadata?.readOnly === true;
    const channel = channelFromMetadata(metadata);
    const membersCount = membersFromMetadata(metadata);
    const [description, setDescription] = useState("");
    const [draft, setDraft] = useState("");
    const [editing, setEditing] = useState(false);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
      if (!ui || !channel || readOnly) return;
      let cancelled = false;
      setEditing(false);
      setDescription("");
      setDraft("");
      void ui.threadDescription(channel).then((next) => {
        if (!cancelled) {
          setDescription(next);
          setDraft(next);
        }
      });
      return () => {
        cancelled = true;
      };
    }, [channel, readOnly]);

    if (!channel) return null;

    const save = async () => {
      if (!ui || saving || readOnly) return;
      setSaving(true);
      try {
        const next = draft.trim();
        await ui.setThreadDescription(channel, next);
        setDescription(next);
        setDraft(next);
        setEditing(false);
      } catch {
        setDraft(description);
      } finally {
        setSaving(false);
      }
    };

    const cancel = () => {
      setDraft(description);
      setEditing(false);
    };

    return (
      <div className="nx-channel-intro" data-testid="channel-intro">
        <div className="nx-channel-intro-glyph" aria-hidden="true">
          #
        </div>
        <div className="nx-channel-intro-name">#{channel}</div>
        {editing && !readOnly ? (
          <textarea
            autoFocus
            className="nx-channel-intro-descedit"
            placeholder={`Add a description for #${channel}… (Enter to save, Esc to cancel)`}
            value={draft}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => void save()}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (shouldSubmitComposerKey(event, "enter")) {
                event.preventDefault();
                void save();
              } else if (event.key === "Escape") {
                event.preventDefault();
                cancel();
              }
            }}
          />
        ) : (
          <div className="nx-channel-intro-subrow">
            <span className="nx-channel-intro-sub">
              {description ||
                `The start of #${channel}. Everything this channel has seen starts here.`}
              {membersCount ? ` · ${membersCount} members` : ""}
            </span>
            {ui && !readOnly ? (
              <button
                type="button"
                className="nx-channel-intro-edit"
                title="Edit description"
                onClick={() => {
                  setDraft(description);
                  setEditing(true);
                }}
              >
                Edit
              </button>
            ) : null}
          </div>
        )}
      </div>
    );
  };
}

/** ui-less variant: wire hero only, no description fetch/edit. */
export const ChannelIntroTurn = makeChannelIntroTurn(null);
