// A/B dev flag for the new AG-UI / CopilotKit chat (chat-frontend decision #5:
// run old + new side by side during test, delete the old after). Mirrors the
// displayShapeBrokerEnabled() pattern — flip via localStorage in the dev console.
const AGUI_CHAT_FLAG_KEY = "lens.aguiChatEnabled";

export function aguiChatEnabled(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      window.localStorage.getItem(AGUI_CHAT_FLAG_KEY) === "true"
    );
  } catch {
    return false;
  }
}
