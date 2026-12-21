// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishTicketOwnerNames } from "@/lib/ticketOwnerNamesCache";
import type { ProjectDoc } from "@/ui/extensions/host";
import { ProjectPageSource } from "./ProjectPageSource";

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  CodeMirrorViewer: ({ value }: { value: string }) => <pre>{value}</pre>,
  readProjectDoc: vi.fn(),
  writeProjectDoc: vi.fn(),
}));

afterEach(() => {
  cleanup();
});

describe("ProjectPageSource external author display", () => {
  it("resolves a cached durable agent ID to its display name and hides unknown raw IDs", () => {
    const knownId = "a_s_01234567008ea7b72ef002acd12835d9";
    const unknownId = "a_s_99999999999999999999999999999999";
    publishTicketOwnerNames("proj-lens", [{ id: knownId, label: "keeper" }]);

    const source = "---\ntitle: Notes\n---\n\nBody.\n";
    const doc = {
      project_id: "proj-lens",
      kind: "docs",
      slug: "notes",
      title: "Notes",
      content: source,
      sha256: "abc",
      path: "/tmp/notes.md",
      section: "docs",
      header: { title: "Notes" },
      contributors: [],
      updated_at: 1,
    } as unknown as ProjectDoc;

    const { rerender } = render(
      <ProjectPageSource
        projectId="proj-lens"
        doc={doc}
        source={source}
        externalChange={{ sha256: "def", author: knownId }}
        writer={vi.fn()}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    const knownAlert = screen.getByRole("alert").textContent ?? "";
    expect(knownAlert).toContain("keeper saved a newer version");
    expect(knownAlert).not.toContain(knownId);

    rerender(
      <ProjectPageSource
        projectId="proj-lens"
        doc={doc}
        source={source}
        externalChange={{ sha256: "ghi", author: unknownId }}
        writer={vi.fn()}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    const unknownAlert = screen.getByRole("alert").textContent ?? "";
    expect(unknownAlert).toContain("Unknown agent saved a newer version");
    expect(unknownAlert).not.toContain(unknownId);
  });
});
