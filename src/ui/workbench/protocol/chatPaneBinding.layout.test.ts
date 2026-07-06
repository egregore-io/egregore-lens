import { describe, expect, it } from "vitest";
import {
  createDefaultLayout,
  createIdFactory,
  openSurface,
  surfaceIdsInTree,
} from "./layoutReducer";

describe("chat pane binding layout identity", () => {
  it("opens distinct surfaces for the same extension surface with different bindings", () => {
    const ids = createIdFactory();
    let state = createDefaultLayout(ids);

    const first = openSurface(
      state,
      {
        kind: "extension",
        extensionId: "lens.example",
        extensionSurfaceId: "side-chat",
        surfaceId: "extension:lens.example:side-chat:right:chat-one",
        title: "One",
        regionAffinity: "right",
        chatBinding: {
          resolverId: "lens.example.conversation",
          target: { target: "one" },
        },
      },
      ids,
    );
    state = first.state;

    const second = openSurface(
      state,
      {
        kind: "extension",
        extensionId: "lens.example",
        extensionSurfaceId: "side-chat",
        surfaceId: "extension:lens.example:side-chat:right:chat-two",
        title: "Two",
        regionAffinity: "right",
        chatBinding: {
          resolverId: "lens.example.conversation",
          target: { target: "two" },
        },
      },
      ids,
    );

    expect(second.surfaceId).not.toBe(first.surfaceId);
    expect(surfaceIdsInTree(second.state.regions.right.tree)).toContain(
      first.surfaceId,
    );
    expect(surfaceIdsInTree(second.state.regions.right.tree)).toContain(
      second.surfaceId,
    );
  });

  it("focuses the existing surface for the same binding", () => {
    const ids = createIdFactory();
    const first = openSurface(
      createDefaultLayout(ids),
      {
        kind: "extension",
        extensionId: "lens.example",
        extensionSurfaceId: "side-chat",
        surfaceId: "extension:lens.example:side-chat:right:chat-one",
        title: "One",
        regionAffinity: "right",
        chatBinding: {
          resolverId: "lens.example.conversation",
          target: { target: "one" },
        },
      },
      ids,
    );

    const second = openSurface(
      first.state,
      {
        kind: "extension",
        extensionId: "lens.example",
        extensionSurfaceId: "side-chat",
        surfaceId: "extension:lens.example:side-chat:right:chat-one",
        title: "One again",
        regionAffinity: "right",
        chatBinding: {
          resolverId: "lens.example.conversation",
          target: { target: "one" },
        },
      },
      ids,
    );

    expect(second.surfaceId).toBe(first.surfaceId);
  });
});
