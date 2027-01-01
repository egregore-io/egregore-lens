import { openAsTabInMain } from "@/stores/workbench/layout/deliberateMainTab";
import { openButtonHandlers } from "@/ui/design/primitives/overlays";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";

export function fileOpenActions(path: string, onOpen: () => void, phone = false) {
  const onOpenTab = () => openAsTabInMain(() => openChatFileInRail(path, { destination: "main" }));
  return {
    menu: { onOpen, onOpenInRail: () => openChatFileInRail(path, { destination: "right" }), onOpenTab },
    button: openButtonHandlers(onOpen, phone ? undefined : onOpenTab),
  };
}
