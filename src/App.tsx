import "./scaffolds";
import "./lib/modes/registry";
import "./surfaces/chat/dock/builtins";
import { WorkspaceProvider } from "./workspace/WorkspaceProvider";
import { Shell } from "./shell/Shell";

export default function App() {
  return (
    <WorkspaceProvider>
      <Shell />
    </WorkspaceProvider>
  );
}
