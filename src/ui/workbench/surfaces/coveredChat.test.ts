import { expect, it } from "vitest";
import { createDefaultLayout, createIdFactory, maximizeSurface, openSurface, type SurfaceOpenInput, type WorkbenchLayoutState } from "@/ui/workbench/protocol";
import { EXEMPT_LAYOUT_BOOTSTRAP } from "@/ui/workbench/contracts/conformanceGate";
import { chatBehind, coversChat } from "./coveredChat";

const ids = createIdFactory();
const open = (state: WorkbenchLayoutState, input: Partial<SurfaceOpenInput> & Pick<SurfaceOpenInput, "kind">) =>
  openSurface(state, { placement: "tab", regionAffinity: "main", navProvenance: EXEMPT_LAYOUT_BOOTSTRAP, title: input.kind, ...input }, ids);
const chat = { kind: "extension", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation", presentation: "chat", params: { target: "scout" } } as const;

it("knows a mock-up, a page and a file over the chat, and nothing while the chat is in sight", () => {
  const talking = open(createDefaultLayout(ids), chat);
  expect(coversChat(talking.state)).toBeNull();
  const reading = open(talking.state, { kind: "browser" });
  expect(coversChat(reading.state)).toMatchObject({ words: "this page" });
  expect(chatBehind(reading.state, null)?.id).toBe(talking.surfaceId);
  const beside = open(talking.state, { kind: "mockups", regionAffinity: "right" });
  expect(coversChat(beside.state)).toBeNull();
  expect(coversChat(maximizeSurface(beside.state, beside.surfaceId))).toMatchObject({ words: "this mock-up" });
});

it("counts every other page as well, so an agent can be written to from everywhere", () => {
  const board = open(createDefaultLayout(ids), { kind: "extension", extensionId: "lens.action-board", extensionSurfaceId: "action-board" });
  expect(coversChat(board.state)).toMatchObject({ words: "this page" });
  // The chat beside it is enough.
  expect(coversChat(open(board.state, { ...chat, regionAffinity: "right" }).state)).toBeNull();
  expect(coversChat(open(board.state, { kind: "files", regionAffinity: "right" }).state)).toMatchObject({ words: "this file" });
  expect(coversChat(open(board.state, { kind: "picker" }).state)).toBeNull();
});
