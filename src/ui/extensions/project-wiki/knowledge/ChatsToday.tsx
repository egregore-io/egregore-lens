import { isBridgeFeatureEnabled } from "../../../../../plugins/lens.nexus/ui/bridgeSwitches";

/** The pages describe chats over the bridge. While that is switched off, they say so. */
export function ChatsToday() {
  if (isBridgeFeatureEnabled("history") && isBridgeFeatureEnabled("send")) return null;
  return <p>At the moment, chats in Lens still go through the Gateway. The bridge takes over with a later version.</p>;
}
