// @vitest-environment jsdom
// Nerve Center pages render @agent, T-number, and lens:// references as chips
// (with hover peeks for known agents) across paragraphs, lists, and tables,
// while unknown @names stay plain text.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceScope } from "@/ui/features/references/ReferenceLink";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import {
  registerScopedReferenceKind,
  type ReferenceScope as ReferenceScopeValue,
} from "@/ui/features/references/references";
import { DocumentTable, DocumentTableScope } from "./DocumentTable";
import { ProjectCommitScope, commitMarkdownComponents } from "./ProjectCommits";
import { ReaderListItem, ReaderSession } from "./ReaderLists";
import { readerProse } from "./ReaderProse";

const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  cleanup();
  resetReferenceDataForTests();
  vi.restoreAllMocks();
});

const PAGE_URI = "lens://project/p1/plans/demo";
const SAMPLE = [
  `Paragraph with @known, @unknown, T-11, and ${PAGE_URI}.`,
  "",
  `- List item with @known, @unknown, T-12, and ${PAGE_URI}.`,
  "",
  "| Who | Ticket | Page |",
  "| --- | --- | --- |",
  `| @known, @unknown | T-13 | ${PAGE_URI} |`,
].join("\n");

describe("Nerve Center page references", () => {
  it("renders known @agents, T-numbers, and lens:// links as chips in text, lists, and tables while leaving unknown names plain", async () => {
    const peek = vi.fn(() => ({
      type: "agent" as const,
      name: "known",
      harness: "claude",
      jobRole: "reviewer",
      state: "online",
      work: "checking release",
    }));
    disposers.push(registerScopedReferenceKind({
      id: "test.page/agent",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope: ReferenceScopeValue) =>
          scope.allowAgentRosterLookup
            ? new Map([["known", { id: "a_known", label: "known", jobRole: "reviewer" }]])
            : null,
        confirm: (token) => ({ target: token }),
        peek,
      },
      open: () => true,
    }));

    const components = {
      ...commitMarkdownComponents,
      ...readerProse,
      li: ReaderListItem,
      table: DocumentTable,
    };

    const { container } = render(
      <ReferenceScope value={{ projectId: "p1", links: [], allowAgentRosterLookup: true }}>
        <ProjectCommitScope projectId="p1" source={SAMPLE}>
          <ReaderSession>
            <DocumentTableScope.Provider value={{ documentKey: "p1:plans/demo", tableKey: "top:0" }}>
              <StreamdownMarkdown
                mode="static"
                referencePathsInCode
                content={SAMPLE}
                components={components}
              />
            </DocumentTableScope.Provider>
          </ReaderSession>
        </ProjectCommitScope>
      </ReferenceScope>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll(".lens-refchip--agent")).toHaveLength(3);
      expect(container.querySelectorAll(".lens-refchip--ticket")).toHaveLength(3);
      expect(container.querySelectorAll("a[data-lens-project-page-link]")).toHaveLength(3);
    });

    const p = container.querySelector("p")!;
    const li = container.querySelector("li")!;
    const row = container.querySelector("tbody tr")!;

    for (const host of [p, li, row]) {
      expect(host.querySelector(".lens-refchip--agent")?.textContent).toContain("known");
      expect(host.querySelector(".lens-refchip--ticket")).toBeTruthy();
      expect(host.querySelector("a[data-lens-project-page-link]")).toBeTruthy();
      expect(host.textContent).toContain("@unknown");
    }
    expect(container.querySelectorAll(".lens-refchip--agent")).toHaveLength(3);

    const tableAgent = row.querySelector<HTMLElement>(".lens-refchip--agent")!;
    fireEvent.pointerEnter(tableAgent, { pointerType: "mouse" });
    fireEvent.pointerMove(tableAgent, { pointerType: "mouse" });
    await waitFor(() => expect(peek).toHaveBeenCalled());
    expect(await screen.findByText(/checking release/)).toBeTruthy();
  });
});
