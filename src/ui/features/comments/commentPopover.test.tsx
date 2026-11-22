// @vitest-environment jsdom
// The comments explanation popovers keep a gap from the window edge (C40):
// collision padding local to these popovers. Radix consumes the prop without
// reflecting it in the DOM, so the design PopoverContent is wrapped to record
// what it was given; the real popover still renders.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RELAY_PROVENANCE_LABEL } from "./commentFormat";

const seen = vi.hoisted(() => ({ props: [] as Array<Record<string, unknown>> }));

vi.mock("@/ui/design/primitives", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/design/primitives")>();
  function RecordingPopoverContent(props: ComponentProps<typeof actual.PopoverContent>) {
    seen.props.push(props as Record<string, unknown>);
    return <actual.PopoverContent {...props} />;
  }
  return { ...actual, PopoverContent: RecordingPopoverContent };
});

import { ReadOnlyCommentThreads } from "./ReadOnlyCommentThreads";

afterEach(() => {
  cleanup();
  seen.props.length = 0;
});

describe("comments explanation popover placement", () => {
  it("opens with collision padding so it never sits flush on the window edge", async () => {
    render(
      <ReadOnlyCommentThreads
        label="Placement"
        threads={[
          {
            thread: {
              id: "t1",
              alias: "TH-1",
              state: "open",
              title: null,
              subjectAlias: null,
              entryCount: 1,
              createdAt: 1,
              closedAt: null,
            },
            entries: [
              {
                id: "e1",
                alias: "TH-1#1",
                number: 1,
                threadId: "t1",
                author: { kind: "agent", label: "Prism", id: "prism" },
                provenance: "relay",
                body: "Relayed",
                createdAt: 1,
                delivery: [],
              },
            ],
          },
        ]}
      />,
    );
    const panel = screen.getByRole("region", { name: "Placement" });
    const trigger = within(panel).getByRole("button", { name: RELAY_PROVENANCE_LABEL });
    fireEvent.click(trigger);
    await waitFor(() => expect(document.getElementById(trigger.getAttribute("aria-controls") ?? "")).not.toBeNull());
    const props = seen.props.at(-1);
    expect(typeof props?.collisionPadding).toBe("number");
    expect(props?.collisionPadding as number).toBeGreaterThan(0);
  });
});
