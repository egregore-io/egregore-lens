import { useCallback, useSyncExternalStore } from "react";
import { useNavigation } from "@/ui/extensions/host";
import { projectsDashboardViewRef } from "./projectsDashboardNavigation";

type WaitingRequestLanding = { key: string };
let pendingLanding: WaitingRequestLanding | null = null;
const landingListeners = new Set<() => void>();
const readLanding = () => pendingLanding;

function publishLanding(landing: WaitingRequestLanding | null) {
  pendingLanding = landing;
  landingListeners.forEach((listener) => listener());
}

function subscribeLanding(listener: () => void) {
  landingListeners.add(listener);
  return () => { landingListeners.delete(listener); };
}

/** Answer carries a one-shot row focus to the canonical Projects Center view. */
export function useOpenWaitingAgentRequest() {
  const navigation = useNavigation();
  return useCallback((key: string) => {
    navigation.to(projectsDashboardViewRef(null));
    publishLanding({ key });
  }, [navigation]);
}

export function useWaitingRequestLanding() {
  return useSyncExternalStore(subscribeLanding, readLanding, readLanding);
}

export function consumeWaitingRequestLanding(landing: WaitingRequestLanding) {
  if (pendingLanding === landing) publishLanding(null);
}
