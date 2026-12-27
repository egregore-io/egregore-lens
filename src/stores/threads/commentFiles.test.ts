// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import type { AttachmentState } from "@/ports/attachments/AttachmentStore";
import { commentFiles, type CommentFilesBridge } from "./commentFiles";

function setup(source: string | null = null, answers: Record<string, unknown> = {}) {
  let tell!: (id: string, state: AttachmentState) => void;
  const call = vi.fn<CommentFilesBridge["call"]>(async (operation) => answers[operation] ?? null);
  const store = commentFiles({ limits: { count: 10, bytes: 1000 }, call, onState: (told) => { tell = told; } }, () => source);
  return { store, call, tell: (id: string, state: AttachmentState) => tell(id, state) };
}
const shot = () => new File([Uint8Array.from([137, 80, 78, 71])], "shot.png", { type: "image/png" });

it("hands over the place of a chosen file, and the bytes of a pasted one", async () => {
  const chosen = setup("/home/person/shot.png");
  const ref = chosen.store.add(shot());
  expect(ref).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), name: "shot.png", type: "image/png", size: 4 });
  expect(chosen.store.state(ref.id)).toEqual({ status: "waiting" });
  await vi.waitFor(() => expect(chosen.call.mock.calls).toEqual([["create", [{ ...ref, source: "/home/person/shot.png" }]]]));
  const pasted = setup();
  const { id } = pasted.store.add(shot());
  await vi.waitFor(() => expect(pasted.call.mock.calls.map(([operation]) => operation)).toEqual(["create", "write"]));
  expect(pasted.call.mock.calls[1]![1]).toEqual([id, 0, Uint8Array.from([137, 80, 78, 71])]);
  expect(await pasted.store.picture(id, "full")).toMatch(/^data:image\/png;base64,/);
});

it("asks once for a file it does not know, and hears every change after that", async () => {
  const { store, call, tell } = setup();
  const heard = vi.fn();
  const stop = store.subscribe("a", heard);
  store.subscribe("a", () => {});
  await vi.waitFor(() => expect(store.state("a")).toEqual({ status: "missing" }));
  expect(call).toHaveBeenCalledTimes(1);
  tell("a", { status: "failed", reason: "no_space", retry: true });
  expect(store.state("a")).toMatchObject({ reason: "There is no space left on this computer" });
  expect(heard).toHaveBeenCalledTimes(2);
  stop();
  tell("a", { status: "ready" });
  expect(heard).toHaveBeenCalledTimes(2);
});

it("takes a stored picture for what its bytes are", async () => {
  const { store } = setup(null, { read: new TextEncoder().encode("<svg onload='x'/>") });
  expect(await store.picture("a", "full")).toMatch(/^data:application\/octet-stream/);
});
