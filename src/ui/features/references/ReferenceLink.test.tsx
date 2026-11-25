// @vitest-environment jsdom
// References are clickable on every surface through one registry: plain text
// (comment entries, board text), chat and channel Markdown, and a ticket
// opens its task in a tab of its own.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const openTaskTab = vi.hoisted(() => vi.fn());
vi.mock("@/plugin/taskDiscussionSideOpen", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/plugin/taskDiscussionSideOpen")>()),
  openTaskTab,
}));

import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ActionCardFace } from "@/ui/extensions/action-board/ActionBoardCard";
import { ReferenceText } from "./ReferenceLink";
import { openReference, referenceFor, registerReferenceKind } from "./references";

afterEach(() => {
  cleanup();
  openTaskTab.mockReset();
});

function demoKind(open = vi.fn()) {
  return {
    open,
    remove: registerReferenceKind({
      id: "demo.channel",
      exact: (token) => (token.trim() === "#ops" ? { kind: "demo.channel", text: "#ops", value: "ops" } : null),
      scan: (text) => [...text.matchAll(/(?<![\w#])#ops(?![\w-])/g)].map((match) => ({
        start: match.index ?? 0, end: (match.index ?? 0) + 4, ref: { kind: "demo.channel", text: "#ops", value: "ops" },
      })),
      open,
      describe: () => "#ops, 3 members",
    }),
  };
}

describe("ReferenceText (comment entries, board text)", () => {
  it("makes registered references clickable and leaves the rest as text; the click stays its own", () => {
    const { open, remove } = demoKind();
    const outer = vi.fn();
    render(<div onClick={outer}><ReferenceText text="Raised in #ops by someone." /></div>);
    const link = screen.getByRole("button", { name: "#ops" });
    expect(link.getAttribute("title")).toBe("#ops, 3 members");
    fireEvent.click(link);
    expect(open).toHaveBeenCalledWith({ kind: "demo.channel", text: "#ops", value: "ops" }, {});
    expect(outer).not.toHaveBeenCalled();
    expect(screen.getByText(/Raised in/).textContent).toBe("Raised in #ops by someone.");
    remove();
  });

  it("a reference whose kind cannot open here stays plain text (a ticket with no layout to open a tab in is still a link)", () => {
    const remove = registerReferenceKind({
      id: "demo.inert",
      exact: () => null,
      scan: (text) => (text.includes("X-1") ? [{ start: text.indexOf("X-1"), end: text.indexOf("X-1") + 3, ref: { kind: "demo.inert", text: "X-1", value: "1" } }] : []),
    });
    render(<ReferenceText text="See X-1 and T-4." />);
    expect(screen.queryByRole("button", { name: "X-1" })).toBeNull();
    expect(screen.getByRole("button", { name: "T-4" })).toBeTruthy();
    remove();
  });

  it("a ticket opens its task in a tab through the task door", () => {
    const layout = { state: {} } as never;
    expect(openReference(referenceFor("T-12")!, { layout })).toBe(true);
    expect(openTaskTab).toHaveBeenCalledWith(layout, "T-12");
    expect(openReference(referenceFor("T-12")!, {})).toBe(false);
  });
});

describe("chat and channel Markdown", () => {
  it("links tickets and registered kinds in prose and exact code spans, never in fenced code", async () => {
    const { open, remove } = demoKind();
    render(<StreamdownMarkdown content={"Picked up T-21 from #ops, also `T-22`.\n\n```\nT-23 in code\n```"} />);
    expect(await screen.findByRole("button", { name: "T-21" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "T-22" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "T-23" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "#ops" }));
    expect(open).toHaveBeenCalledTimes(1);
    remove();
  });
});

describe("board card text", () => {
  it("a card's description links the tickets it names", () => {
    const item = {
      id: "a1", ref: "T-1", title: "Wire the board", description: "Blocked by T-3.", status: "todo", priority: "medium",
      updatedAt: Date.now(), assignee: { type: "user", id: "" }, labels: [],
    } as never;
    render(
      <ActionCardFace item={item} onMove={() => undefined} toggleProps={{}} dragProps={{}} ownerLabelId="o" ageLabelId="a" />,
    );
    expect(screen.getByRole("button", { name: "T-3" })).toBeTruthy();
  });
});
