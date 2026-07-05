// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolCallChip } from "@/lib/types";
import { ToolCallRow } from "./ToolCallRow";

function chip(overrides: Partial<ToolCallChip>): ToolCallChip {
  return {
    id: "t1",
    kind: "tool_call",
    name: "read_file",
    params: {},
    status: "done",
    timestamp: 1,
    ...overrides,
  };
}

describe("ToolCallRow", () => {
  afterEach(() => {
    cleanup();
  });

  it("sets the visual kind from the tool shape", () => {
    const { container } = render(
      <ToolCallRow chip={chip({ params: { path: "/tmp/a.ts" } })} />,
    );
    expect(
      container.querySelector('.lens-tool-call-row[data-kind="read"]'),
    ).not.toBeNull();
  });

  it("renders a thumbnail when a param is a bare image path", async () => {
    // The thumbnail is fail-silent: no bridge (or a failed read) renders
    // NOTHING rather than a broken image. Stub the bridge so the happy
    // path is what's under test.
    (window as unknown as Record<string, unknown>).lensElectron = {
      readToolImageThumbnail: async () => "data:image/png;base64,AAAA",
    };
    try {
      const { container } = render(
        <ToolCallRow
          chip={chip({ params: { path: "/tmp/shot.png" } })}
        />,
      );
      await waitFor(() =>
        expect(container.querySelector(".lens-tool-row-thumb")).not.toBeNull(),
      );
    } finally {
      delete (window as unknown as Record<string, unknown>).lensElectron;
    }
  });

  it("renders NO thumbnail when the bridge is absent (fail-silent)", () => {
    const { container } = render(
      <ToolCallRow chip={chip({ params: { path: "/tmp/shot.png" } })} />,
    );
    expect(container.querySelector(".lens-tool-row-thumb")).toBeNull();
  });

  it("does NOT thumbnail a command line that merely mentions an image", () => {
    const { container } = render(
      <ToolCallRow
        chip={chip({
          name: "shell",
          params: { command: "node shot.mjs /tmp/out.png" },
        })}
      />,
    );
    expect(container.querySelector(".lens-tool-row-thumb")).toBeNull();
  });
});
