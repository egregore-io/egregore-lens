import "@/ui/scaffolds";
import "@/ui/workbench/views";
import "@/ui/features/chat/dock/builtins";
import "@/ui/extensions/bundled";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";

export default function App() {
  return (
    <WindowStoreProvider>
      <SessionStoreProvider>
        <WorkbenchShell />
      </SessionStoreProvider>
    </WindowStoreProvider>
  );
}
