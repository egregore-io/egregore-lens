import type { UnlistenFn } from "@tauri-apps/api/event";
import { nativeListen } from "../transports/nativeEvents";
import { aguiChannel, GLOBAL_AGUI_CHANNEL } from "./types";

export function listenGlobalAguiChannel(
  handler: (payload: string) => void,
): Promise<UnlistenFn> {
  return listenAguiChannel(GLOBAL_AGUI_CHANNEL, handler);
}

export function listenSessionAguiChannel(
  sessionId: string,
  handler: (payload: string) => void,
): Promise<UnlistenFn> {
  return listenAguiChannel(aguiChannel(sessionId), handler);
}

function listenAguiChannel(
  channel: string,
  handler: (payload: string) => void,
): Promise<UnlistenFn> {
  return nativeListen<string>(channel, ({ payload }) => handler(payload));
}
