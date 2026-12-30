// @vitest-environment jsdom
// (re-ported from 0b0842dfb): a Nexus chat tab moving to another OS window takes
// its draft (keyed by its tab) and the binding it was written for; the source keeps no
// copy, not even under the chat's identity key. The queue already lives in the daemon.
import { afterEach, describe, expect, it } from "vitest";
import { readingKey, readingPosition, rememberReadingPosition } from "@/ui/features/chat/lens-copilot/components/chatReadingPosition";
import { deriveNexusConversationIdentity } from "../runtime";
import { composerDraftRegistry } from "@/ui/features/chat/composer/ComposerDraft";
import {
  exportTabState,
  importTabState,
  releaseTabState,
} from "@/stores/workbench/windows/tabStateCarriers";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { registerNexusDraftCarrier, registerNexusQueueTextCarrier } from "./Conversation";

type Retained = { text: string; transferKey: string; viewer: string | null; gateway: string | null };

const tab = { id: "surface-designer", kind: "extension", title: "Designer" } as SurfaceInstance;
const disposers: Array<() => void> = [];
afterEach(() => {
  while (disposers.length) disposers.pop()!();
});

function entry(text: string): Retained & Record<string, unknown> {
  return {
    text,
    transferKey: "session:gw|designer|s-1",
    viewer: "principal",
    gateway: "http://127.0.0.1:4999",
    dmAttempt: null,
    pendingAttemptToken: null,
    optimisticClearToken: null,
  };
}

describe("a Nexus chat's draft moves with its tab", () => {
  it("exports the tab's draft, the destination retains it under the same tab key, the source lets go of every copy", () => {
    const sourceUi = {};
    disposers.push(registerNexusDraftCarrier(sourceUi as never));
    const source = composerDraftRegistry<unknown, Retained>(sourceUi);
    const file = { id: "file", label: "plan.txt", media_kind: "file", path: "/plan.txt" };
    source.retain("surface:surface-designer", {
      ...entry("half a thought"), attachments: [{ ...file, previewUrl: "blob:local" }],
    } as Retained);
    source.retain("session:session:gw|designer|s-1", entry("half a thought"));

    const state = exportTabState(tab);
    expect(state["nexus-drafts"]).toEqual({
      text: "half a thought", attachments: [file],
      transferKey: "session:gw|designer|s-1",
      viewer: "principal",
      gateway: "http://127.0.0.1:4999",
    });

    releaseTabState(tab);
    expect([...source.retained.keys()]).toEqual([]);
    disposers.pop()!();

    // The destination window: its own Nexus UI, nothing held yet.
    const destinationUi = {};
    disposers.push(registerNexusDraftCarrier(destinationUi as never));
    importTabState(tab, JSON.parse(JSON.stringify(state)));
    const destination = composerDraftRegistry<unknown, Retained>(destinationUi);
    expect(destination.retained.get("surface:surface-designer")).toMatchObject({
      text: "half a thought", attachments: [file],
      transferKey: "session:gw|designer|s-1",
    });
  });

  it("an empty draft carries nothing", () => {
    const ui = {};
    disposers.push(registerNexusDraftCarrier(ui as never));
    expect(exportTabState(tab)["nexus-drafts"]).toBeUndefined();
  });
});

it("moves the reading place with an exact session tab even without a draft or queue", () => {
  const lane = { mode: "session", target: "writer", agentId: "a_writer", sessionId: "s_writer", gatewayUrl: "http://g" };
  const session = { ...tab, params: lane } as SurfaceInstance;
  const identity = (mode: "session", target: string, authority: typeof lane) =>
    deriveNexusConversationIdentity({ ...authority, mode, target, gateway: authority.gatewayUrl })!;
  const ui = { resolveConversationIdentity: identity, queuedTextsForLane: () => [] };
  disposers.push(registerNexusQueueTextCarrier(ui as never));
  const key = readingKey(identity("session", lane.target, lane));
  const view = document.createElement("div");
  Object.defineProperty(view, "clientHeight", { value: 400 });
  const turn = view.appendChild(document.createElement("div"));
  turn.dataset.readingRow = "visible";
  turn.getBoundingClientRect = () => new DOMRect(0, -40, 400, 180);
  rememberReadingPosition(key, view, 0);
  const state = JSON.parse(JSON.stringify(exportTabState(session)));
  releaseTabState(session);
  expect(readingPosition(key)).toBeUndefined();
  const successor = { ...lane, sessionId: "s_new" };
  importTabState({ ...session, params: successor }, state);
  expect(readingPosition(readingKey(identity("session", lane.target, successor)))).toBeUndefined();
  importTabState({ ...session, id: "other-window" }, state);
  expect(readingPosition(key)).toMatchObject({ rowId: "visible", offset: -40 });
  releaseTabState(session);
});

describe("a Nexus session tab's queued-message text moves with it", () => {
  it("exports the lane's queued texts and the destination shows them for the same commands", () => {
    const lane = { mode: "session", target: "designer", agentId: "a_designer", sessionId: "s_designer", gatewayUrl: "http://g" };
    const session = { ...tab, params: lane } as SurfaceInstance;
    const asked: unknown[] = [];
    const source = {
      queuedTextsForLane: (target: string, authority: unknown) => {
        asked.push([target, authority]);
        return [{ commandId: "cmd-1", clientMessageId: "cid-1", text: "queued words" }];
      },
      adoptCarriedQueueCommands: () => undefined,
    };
    disposers.push(registerNexusQueueTextCarrier(source as never));
    const state = exportTabState(session);
    expect(asked).toEqual([["designer", { agentId: "a_designer", sessionId: "s_designer", gatewayUrl: "http://g" }]]);
    disposers.pop()!();
    const remembered: unknown[] = [];
    disposers.push(registerNexusQueueTextCarrier({
      queuedTextsForLane: () => [],
      adoptCarriedQueueCommands: (target: string, authority: unknown, e: unknown[]) => remembered.push([target, authority, e]),
    } as never));
    importTabState(session, JSON.parse(JSON.stringify(state)));
    expect(remembered).toEqual([[
      "designer",
      { agentId: "a_designer", sessionId: "s_designer", gatewayUrl: "http://g" },
      [{ commandId: "cmd-1", clientMessageId: "cid-1", text: "queued words" }],
    ]]);
  });
});

