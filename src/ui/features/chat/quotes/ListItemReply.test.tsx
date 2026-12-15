// @vitest-environment jsdom
// The reply button on list items, through the real Markdown renderer
// (AssistantMarkdown, Streamdown, its section split and the path linker):
// which items get one, and exactly which source lines and text each names.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import {
  ChatListItemRepliesContext,
  LIST_ITEM_REPLY_COMPONENTS,
  ListItemReplyBlock,
  ListItemReplyScope,
  type ChatListItemReplies,
} from "./ListItemReply";
import { replyChipLabel, listItemMatches, type ListItemSourceText } from "./listItemSource";

afterEach(cleanup);

const BODY = [
  "Three options for the build:",
  "",
  "1. Ship the fix now (see /home/x/a.ts)",
  "2. Hold for Bravo",
  "   - nested a",
  "   - nested b",
  "3. Revert the references merge",
  "",
  "> - quoted item, not the agent's own list",
  "",
  "- [ ] task item",
  "- with code:",
  "",
  "  ```ts",
  "  const x = 1;",
  "  ```",
  "",
  "Again:",
  "",
  "- same",
  "",
  "And:",
  "",
  "- same",
].join("\n");

function mount(options: { body?: string; original?: string; enabled?: boolean; selected?: (start: number) => boolean; voice?: boolean } = {}) {
  const added: ListItemSourceText[] = [];
  const replies: ChatListItemReplies = {
    enabled: options.enabled ?? true,
    add: vi.fn((_from: Element, messageId: string, item: ListItemSourceText) => {
      expect(messageId).toBe("m_7c41d2e9");
      added.push(item);
    }),
    isSelected: (_messageId, item) => options.selected?.(item.start) ?? false,
  };
  const body = options.body ?? BODY;
  const view = render(
    <ChatListItemRepliesContext.Provider value={replies}>
      <div className="markdown-body" data-testid="body">
        <ListItemReplyScope messageId="m_7c41d2e9" visible={body} original={options.original ?? body}
          paragraph={options.voice ? ({ node, ...props }) => <p {...props} data-voice={node?.tagName} /> : undefined}>
          <AssistantMarkdown
            content={body}
            components={LIST_ITEM_REPLY_COMPONENTS}
            BlockComponent={ListItemReplyBlock}
          />
        </ListItemReplyScope>
      </div>
    </ChatListItemRepliesContext.Provider>,
  );
  return { ...view, added, replies };
}

async function buttons() {
  return screen.findAllByRole("button", { name: /^Reply to item / });
}

describe("list item reply buttons", () => {
  it("briefly reveals the phone reply hint on the tapped block without adding a reply", async () => {
    const {added} = mount({body:"Read **this**.", voice:true});
    const reply = await screen.findByRole("button", {name:/Reply to paragraph/});
    const block = reply.closest("p")!;
    document.documentElement.setAttribute("data-lens-phone", "");
    vi.useFakeTimers();
    try {
      fireEvent.click(block.querySelector("strong")!);
      expect(block.hasAttribute("data-reply-hint")).toBe(true);
      expect(added).toHaveLength(0);
      vi.advanceTimersByTime(2000);
      expect(block.hasAttribute("data-reply-hint")).toBe(false);
    } finally {
      document.documentElement.removeAttribute("data-lens-phone");
      vi.useRealTimers();
    }
  });
  it("keeps voice paragraphs and quotes original blocks without nested or quoted duplicates", async () => {
    const body = "## Choices\n\nSee /home/x/a.ts\nand **decide**.\n\n> ### Quoted\n>\n> Skip\n\n- First\n\n  Still first\n\n- Second";
    const { added } = mount({ body, voice: true });
    const heading = await screen.findByRole("button", { name: /^Reply to heading / });
    const paragraph = screen.getByRole("button", { name: /^Reply to paragraph / });
    expect(paragraph.closest("p[data-voice=p][data-list-item-reply]")).not.toBeNull();
    expect(screen.getAllByRole("button", { name: /^Reply to / })).toHaveLength(4);
    fireEvent.click(heading);
    fireEvent.click(paragraph);
    expect(added).toMatchObject([
      { kind: "heading", start: 1, end: 1, text: "## Choices" },
      { kind: "paragraph", start: 3, end: 4, text: "See /home/x/a.ts\nand **decide**." },
    ]);
    expect(listItemMatches(body, added[1]!)).toBe(true);
    expect(listItemMatches(body.replace("decide", "wait"), added[1]!)).toBe(false);
  });

  it("offers one keyboard-reachable button per top-level and one-level-nested item, none inside a blockquote", async () => {
    const { added } = mount();
    const found = await buttons();
    expect(found.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Reply to item 1. Ship the fix now (see /home/x/a.ts)",
      "Reply to item 2. Hold for Bravo",
      "Reply to item - nested a",
      "Reply to item - nested b",
      "Reply to item 3. Revert the references merge",
      "Reply to item - [ ] task item",
      "Reply to item - with code:",
      "Reply to item - same",
      "Reply to item - same",
    ]);
    for (const button of found) {
      expect(button.tagName).toBe("BUTTON");
      expect(button.getAttribute("type")).toBe("button");
      expect(button.tabIndex).toBe(0);
      button.focus();
      expect(document.activeElement).toBe(button);
    }
    expect(screen.getByText(/quoted item/).closest("li")?.querySelector("button")).toBeNull();
    expect(added).toEqual([]);
  });

  it("names each item by its source lines and its text as written, marker included", async () => {
    const { added } = mount();
    for (const button of await buttons()) fireEvent.click(button);
    expect(added).toEqual([
      { start: 3, end: 3, depth: 1, marker: "1.", text: "1. Ship the fix now (see /home/x/a.ts)" },
      { start: 4, end: 4, depth: 1, marker: "2.", text: "2. Hold for Bravo" },
      { start: 5, end: 5, depth: 2, marker: "-", parentStart: 4, text: "2. Hold for Bravo\n   - nested a" },
      { start: 6, end: 6, depth: 2, marker: "-", parentStart: 4, text: "2. Hold for Bravo\n   - nested b" },
      { start: 7, end: 7, depth: 1, marker: "3.", text: "3. Revert the references merge" },
      { start: 11, end: 11, depth: 1, marker: "-", text: "- [ ] task item" },
      { start: 12, end: 16, depth: 1, marker: "-", text: "- with code:\n\n  ```ts\n  const x = 1;\n  ```" },
      { start: 20, end: 20, depth: 1, marker: "-", text: "- same" },
      { start: 24, end: 24, depth: 1, marker: "-", text: "- same" },
    ]);
  });

  it("offers nothing when the shown text is not the message's own text", async () => {
    mount({ original: "something else entirely" });
    await screen.findByText(/Three options/);
    await waitFor(() => expect(screen.getAllByRole("listitem").length).toBeGreaterThan(0));
    expect(screen.queryAllByRole("button", { name: /^Reply to / })).toEqual([]);
  });

  it("draws the list as the plain renderer does when replies are off, but for its unstyled Tailwind names", async () => {
    const plain = render(<div className="markdown-body" data-testid="body"><AssistantMarkdown content={BODY} /></div>);
    await waitFor(() => {
      expect(plain.getByTestId("body").querySelectorAll("li").length).toBeGreaterThan(0);
      expect(plain.getByTestId("body").querySelector(".lens-chat-code-linebody")).toBeTruthy();
    });
    const expected = plain.getByTestId("body").cloneNode(true) as HTMLElement;
    plain.unmount();
    // The renderer's own utility names on a list item (read off a plain item)
    // have no stylesheet in Lens (app/styles/markdown-and-transcript.css);
    // nothing else may differ.
    const plainItem = [...expected.querySelectorAll("li")].find((item) => item.textContent === "same")!;
    const rendererOwn = [...plainItem.classList];
    expect(rendererOwn.length).toBeGreaterThan(0);
    for (const item of expected.querySelectorAll("li")) {
      item.classList.remove(...rendererOwn);
      if (item.classList.length === 0) item.removeAttribute("class");
    }
    // The same for the quote, which marks what it holds as quoted words.
    for (const quote of expected.querySelectorAll("blockquote")) quote.removeAttribute("class");
    mount({ enabled: false });
    await waitFor(() => {
      expect(screen.getByTestId("body").querySelectorAll("li").length).toBeGreaterThan(0);
      expect(screen.getByTestId("body").querySelector(".lens-chat-code-linebody")).toBeTruthy();
    });
    const drawn = screen.getByTestId("body");
    expect(drawn.querySelector("li.task-list-item")?.getAttribute("data-streamdown")).toBe("list-item");
    expect(drawn.isEqualNode(expected)).toBe(true);
  });

  it("marks an item whose reply is already waiting, and still lets it be reached", async () => {
    mount({ selected: (start) => start === 7 });
    const third = (await buttons())[4]!;
    expect(third.getAttribute("data-selected")).toBe("true");
    expect((await buttons())[0]!.getAttribute("data-selected")).toBeNull();
  });
});

it("keeps nested Markdown, code punctuation and long destinations out of reply chip markup", () => {
  expect(replyChipLabel({ depth: 1, text: "- **T-1321,** the jump-to-latest button;" }))
    .toBe("T-1321, the jump-to-latest button;");
  expect(replyChipLabel({ depth: 2, text: "Context\n- [**View**](https://example.com/" + "a".repeat(100) + ") and `file_name`" }))
    .toBe("View and file_name");
});
