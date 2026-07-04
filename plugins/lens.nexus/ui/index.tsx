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
import { makeNexusSignalTurn, NEXUS_SIGNAL_KIND } from "./signalTile";
import { makeConversation, makeSideChat } from "./components/Conversation";
import { makeDashboard } from "./components/Dashboard";
import { makeNexusPane } from "./components/NexusPane";
import { makeRailSection } from "./components/RailSection";
import { NexusUi } from "./runtime";

let unregisterChannelMessage: (() => void) | null = null;
let unregisterChannelIntro: (() => void) | null = null;
let unregisterSignalTile: (() => void) | null = null;
let unlistenOpenLane: (() => void) | null = null;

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
    unregisterSignalTile?.();
    unregisterSignalTile = registerChatRowRenderer(
      NEXUS_SIGNAL_KIND,
      makeNexusSignalTurn((mode, target, me) => ui.openSideChat(mode, target, me)),
    );
    // The core tool-chip envelope (send side) has no plugin access — it
    // dispatches this event when its lane chip is clicked.
    unlistenOpenLane?.();
    const onOpenLane = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const raw = event.detail?.mode;
      const mode = raw === "session" || raw === "dm" ? raw : "thread";
      const target = event.detail?.target;
      const me = typeof event.detail?.me === "string" ? event.detail.me : undefined;
      if (typeof target === "string" && target) ui.openSideChat(mode, target, me);
    };
    window.addEventListener("lens:nexus-open-lane", onOpenLane);
    unlistenOpenLane = () =>
      window.removeEventListener("lens:nexus-open-lane", onOpenLane);
    ctx.surfaces.bind("nexus", makeDashboard(ui));
    ctx.surfaces.bind("nexus-conversation", makeConversation(ui));
    ctx.surfaces.bind("nexus-side-chat", makeSideChat(ui));
    ctx.surfaces.bind("nexus-pane", makeNexusPane(ui));
    ctx.rail.bind("nexus-section", makeRailSection(ui));
    ctx.commands.bind("open-dashboard", () => ctx.nav.openSurface("nexus"));
  },
  deactivate() {
    unregisterChannelMessage?.();
    unregisterChannelMessage = null;
    unregisterChannelIntro?.();
    unregisterChannelIntro = null;
    unregisterSignalTile?.();
    unregisterSignalTile = null;
    unlistenOpenLane?.();
    unlistenOpenLane = null;
  },
};

export default plugin;
