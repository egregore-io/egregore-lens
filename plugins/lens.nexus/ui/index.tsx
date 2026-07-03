// lens.nexus — the plugin UI entry (contract §2: one default export, one
// activate(ctx); the manifest declares EXISTENCE, this module binds
// BEHAVIOR).
import "./nexus.css";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import type { LensPlugin } from "./plugin-api";
import {
  ChannelMessageTurn,
  NEXUS_CHANNEL_MESSAGE_KIND,
} from "./channelMessage";
import { makeConversation } from "./components/Conversation";
import { makeDashboard } from "./components/Dashboard";
import { makeNexusPane } from "./components/NexusPane";
import { makeRailSection } from "./components/RailSection";
import { NexusUi } from "./runtime";

let unregisterChannelMessage: (() => void) | null = null;

const plugin: LensPlugin = {
  activate(ctx) {
    unregisterChannelMessage?.();
    unregisterChannelMessage = registerChatRowRenderer(
      NEXUS_CHANNEL_MESSAGE_KIND,
      ChannelMessageTurn,
    );
    const ui = new NexusUi(ctx);
    ctx.surfaces.bind("nexus", makeDashboard(ui));
    ctx.surfaces.bind("nexus-conversation", makeConversation(ui));
    ctx.surfaces.bind("nexus-pane", makeNexusPane(ui));
    ctx.rail.bind("nexus-section", makeRailSection(ui));
    ctx.commands.bind("open-dashboard", () => ctx.nav.openSurface("nexus"));
  },
  deactivate() {
    unregisterChannelMessage?.();
    unregisterChannelMessage = null;
  },
};

export default plugin;
