import type { UnlistenFn } from "@tauri-apps/api/event";
import { nativeListen } from "../transports/nativeEvents";
import { aguiChannel, GLOBAL_AGUI_CHANNEL } from "./types";

type AguiPayloadHandler = (payload: string) => void;

export function listenGlobalAguiChannel(
  handler: AguiPayloadHandler,
): Promise<UnlistenFn> {
  return listenAguiChannel(GLOBAL_AGUI_CHANNEL, handler);
}

export function listenSessionAguiChannel(
  sessionId: string,
  handler: AguiPayloadHandler,
): Promise<UnlistenFn>;
export function listenSessionAguiChannel(
  sessionId: string,
  agentId: string | null | undefined,
  handler: AguiPayloadHandler,
): Promise<UnlistenFn>;
export function listenSessionAguiChannel(
  sessionId: string,
  agentOrHandler: string | null | undefined | AguiPayloadHandler,
  maybeHandler?: AguiPayloadHandler,
): Promise<UnlistenFn> {
  const agentId =
    typeof agentOrHandler === "function" ? null : agentOrHandler ?? null;
  const handler =
    typeof agentOrHandler === "function" ? agentOrHandler : maybeHandler;
  if (!handler) {
    throw new Error("listenSessionAguiChannel requires a payload handler.");
  }
  return listenAguiChannel(aguiChannel(sessionId, agentId), handler);
}

function listenAguiChannel(
  channel: string,
  handler: AguiPayloadHandler,
): Promise<UnlistenFn> {
  return nativeListen<string>(channel, ({ payload }) => handler(payload));
}
