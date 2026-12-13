import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/features/chat/lens-copilot/styles/lens-copilot.css";
import { createRoot } from "react-dom/client";
import { LensMessageView } from "@/ui/features/chat/lens-copilot/components/LensMessageView";
import type { LensChatViewModel } from "@/ui/features/chat/lens-copilot/adapters/chatContractAdapter";

const root = createRoot(document.getElementById("root")!);
let content = Array.from({ length: 65 }, (_, i) => "Paragraph " + i).join("\n\n");
function paint() {
  const rows = [{ kind: "message", role: "assistant", timestamp: 1, id: "reply", content }];
  const model = {
    ready: true, chatId: "stream", sessionId: "test", rows, messages: rows,
    inFlight: true, toolCalls: [], bootError: null, suggestions: [],
  } as unknown as LensChatViewModel;
  root.render(<LensMessageView viewModel={model} />);
}
paint();
window.addEventListener("stream", () => {
  content += "\n\n**Another** streaming paragraph.";
  paint();
});
