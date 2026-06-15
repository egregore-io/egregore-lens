// The AG-UI / CopilotKit chat is ON by default (chat-frontend decision #5).
// Opt OUT to the legacy chat for A/B comparison via either:
//   • CLI:         launch with `--legacy-chat`  (or env LENS_LEGACY_CHAT=1)
//                  — electron/main.cjs turns that into `?legacyChat=1`.
//   • dev console: localStorage.setItem("lens.aguiChatEnabled", "false")
const AGUI_CHAT_FLAG_KEY = "lens.aguiChatEnabled";

export function aguiChatEnabled(): boolean {
  try {
    if (typeof window === "undefined") return false;
    if (new URLSearchParams(window.location.search).get("legacyChat") === "1") {
      return false;
    }
    return window.localStorage.getItem(AGUI_CHAT_FLAG_KEY) !== "false";
  } catch {
    return true;
  }
}
