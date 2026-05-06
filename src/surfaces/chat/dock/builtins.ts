// Built-in dock contributions. Importing this module registers them.
// Pluggable contributions (extensions, automations) follow the same
// pattern — call `registerChatDock(...)` in their entry module.

import { registerChatDock } from "../ChatDock";
import { ChangesDockRow } from "./ChangesDockRow";
import { BackgroundAgentsDockRow } from "./BackgroundAgentsDockRow";
import { WorkingDockRow } from "./WorkingDockRow";

// Lower priority renders higher in the stack. "Working" sits at the top
// so the busy indicator is the first thing the user sees.
registerChatDock({ id: "working", priority: 50, Render: WorkingDockRow });
registerChatDock({ id: "changes", priority: 100, Render: ChangesDockRow });
registerChatDock({
  id: "background-agents",
  priority: 200,
  Render: BackgroundAgentsDockRow,
});
