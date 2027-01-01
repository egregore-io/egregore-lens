import { useMemo, useState, useSyncExternalStore } from "react";
import { Hash } from "lucide-react";
import { useNexusSnapshot } from "../hooks";
import { channelState, membersSaid, openChannels } from "../paneRows";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { DetailPage, ListRow, PageHeader, SearchField, StatePanel } from "./kit";
import { GatewayOfflineMark } from "./StatusBanner";

/** From here on a list is looked through faster by typing. */
const SEARCH_FROM = 8;

/** All channels. The chosen one opens in the main area, or takes the place of this list beside it. */
export function makeChannelsPage(ui: NexusUi) {
  return function ChannelsPage({ inMain = true, close }: SurfaceRenderProps) {
    const snapshot = useNexusSnapshot(ui.store);
    const unread = useSyncExternalStore(ui.unread.subscribe, ui.unread.getVersion, ui.unread.getVersion);
    const archived = useSyncExternalStore((listener) => ui.onArchiveChange(listener), () => ui.archivedThreadNames().size);
    const [text, setText] = useState("");
    // The marks and what is put away are read inside.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const channels = useMemo(() => openChannels(ui, snapshot), [snapshot, unread, archived]);
    const wanted = text.trim().toLowerCase();
    const shown = channels.filter(({ thread }) => thread.name.toLowerCase().includes(wanted));
    const choose = (name: string) => {
      if (inMain) return ui.openConversation("thread", name);
      ui.openSideChat("thread", name, undefined, undefined, { moveToRegion: true });
      close?.();
    };
    return (
      <DetailPage data-testid="nexus-channels">
        {snapshot.gatewayOffline ? <GatewayOfflineMark onRetry={() => void ui.store.refresh()} /> : null}
        <PageHeader title="Channels" />
        {channels.length >= SEARCH_FROM ? <SearchField value={text} onChange={setText} placeholder="Find a channel" label="Find a channel" /> : null}
        {shown.map((channel) => (
          <ListRow
            key={channel.thread.threadId ?? channel.thread.name}
            leading={<Hash size={16} aria-hidden="true" />}
            title={channel.thread.name}
            subtitle={membersSaid(channel.thread)}
            trailing={<span className="nx-list-said">{channelState(channel)}</span>}
            onClick={() => choose(channel.thread.name)}
          />
        ))}
        {shown.length ? null : (
          <StatePanel tone={snapshot.loading ? "loading" : "empty"} title={snapshot.loading ? "Channels" : wanted ? "Nothing found." : "No channels yet."} />
        )}
      </DetailPage>
    );
  };
}
