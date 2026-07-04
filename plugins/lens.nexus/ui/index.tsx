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
import { ChannelIntroTurn, NEXUS_CHANNEL_INTRO_KIND } from "./channelIntro";
import { makeConversation } from "./components/Conversation";
import { makeDashboard } from "./components/Dashboard";
import { makeNexusPane } from "./components/NexusPane";
import { makeRailSection } from "./components/RailSection";
import { NexusUi } from "./runtime";

let unregisterChannelMessage: (() => void) | null = null;
let unregisterChannelIntro: (() => void) | null = null;

const plugin: LensPlugin = {
  activate(ctx) {
    if (!ctx.chatPlane) {
      throw new Error(
        '[plugin-gate] lens.nexus: ctx.chatPlane unavailable. Declare capability "kernel:chat-plane".',
      );
    }
    unregisterChannelMessage?.();
    unregisterChannelMessage = registerChatRowRenderer(
      NEXUS_CHANNEL_MESSAGE_KIND,
      ChannelMessageTurn,
    );
    unregisterChannelIntro?.();
    unregisterChannelIntro = registerChatRowRenderer(
      NEXUS_CHANNEL_INTRO_KIND,
      ChannelIntroTurn,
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
    unregisterChannelIntro?.();
    unregisterChannelIntro = null;
  },
};

export default plugin;
