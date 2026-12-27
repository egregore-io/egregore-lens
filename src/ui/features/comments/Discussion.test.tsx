// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachmentStoreStandIn, commentsPortStandIn } from "@/ports/attachments/attachmentStoreTestKit";
import type { CommentEntryView } from "@/ports/comments/CommentsPort";
import { ReferenceScope } from "@/ui/features/references/ReferenceLink";
import { registerScopedReferenceKind } from "@/ui/features/references/references";
import type { CommentMentionControl } from "./CommentMentions";
import { DiscussionBox, DiscussionEntries, saveComment, useDiscussionDraft, type DiscussionFeature } from "./Discussion";

const entry = (body: string, agent?: string): CommentEntryView => ({
  id: body, alias: "TH-1#1", number: 1, threadId: "t", body, createdAt: 1_000, delivery: [],
  author: { kind: agent ? "agent" : "user", label: agent ?? "User" }, provenance: agent ? "relay" : "local",
});
const mentions: CommentMentionControl = {
  candidates: [{ key: "l1", label: "builder", seed: "a1", projectId: null, pm: false }, { key: "l2", label: "reviewer", seed: "a2", projectId: null, pm: false }],
  reachOf: () => ({ notified: true, reason: null }),
};
const chips = () => [...document.querySelectorAll("[data-mention]")].map((chip) => chip.getAttribute("data-mention"));

function Box({ port, place = "a", without, onSave }: {
  port: ReturnType<typeof commentsPortStandIn>["port"]; place?: string; without?: readonly DiscussionFeature[];
  onSave: (text: string, files: readonly unknown[], pickedMentions?: readonly import("@/ui/features/mentions").StoredMention[]) => Promise<boolean>;
}) {
  const draft = useDiscussionDraft(port, place);
  return <DiscussionBox port={port} draft={draft} draftKey={place} label="Reply" placeholder="Reply" saveText="Save" saveTitle="Save reply"
    busy={false} mentions={mentions} without={without} onSave={onSave} />;
}
const file = () => new File([new Uint8Array(8)], "plan.pdf", { type: "application/pdf" });
const undo: (() => void)[] = [];
afterEach(() => {
  cleanup();
  undo.splice(0).forEach((stop) => stop());
});

describe("what was said", () => {
  it("draws every known name as a chip, in answers too, where there is no project", () => {
    render(<DiscussionEntries port={null} projectId={null} people={mentions.candidates}
      entries={[entry("@builder please look"), entry("Done, @Reviewer. Ask @nobody.", "builder")]} />);
    expect(chips()).toEqual(["builder", "reviewer"]);
    expect(screen.getByText(/Ask @nobody/)).toBeTruthy();
  });

  it("knows somebody who is not linked to the project", async () => {
    undo.push(registerScopedReferenceKind({ id: "test.names/agent", grammar: { type: "sigil-name", sigil: "@" },
      provider: { index: () => new Map(), confirm: () => null } } as unknown as Parameters<typeof registerScopedReferenceKind>[0]));
    render(<ReferenceScope value={{ gateway: "http://g" }}>
      <DiscussionEntries port={null} projectId={null} people={mentions.candidates} entries={[entry("**Look**, @builder and @nobody")]} />
    </ReferenceScope>);
    await waitFor(() => expect(chips()).toEqual(["builder"]));
    expect(screen.getByText("Look").tagName).toBe("STRONG");
  });
});

describe("the box", () => {
  it("offers names at @, and a choice goes into the text", async () => {
    const { port } = commentsPortStandIn(null);
    render(<Box port={port} onSave={async () => true} />);
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Reply" });
    fireEvent.change(field, { target: { value: "@re", selectionStart: 3 } });
    fireEvent.click(await screen.findByRole("option", { name: /reviewer/ }));
    expect(field.value).toBe("@reviewer ");
  });

  it("saves the text with its files, keeps both when that fails, and is empty afterwards", async () => {
    const { port, control, open } = commentsPortStandIn(attachmentStoreStandIn());
    const thread = open();
    const onSave = vi.fn(async (text: string, files: readonly unknown[]) => {
      if (control.refuse) return false;
      await saveComment(port, thread.id, text, files as never);
      return true;
    });
    render(<Box port={port} onSave={onSave} />);
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Reply" });
    fireEvent.change(field, { target: { value: "See this" } });
    fireEvent.paste(field, { clipboardData: { files: [file()], items: [], types: ["Files"] } });
    expect(screen.getByRole("button", { name: "Remove plan.pdf" })).toBeTruthy();
    control.refuse = true;
    await act(async () => { fireEvent.keyDown(field, { key: "Enter", ctrlKey: true }); });
    expect(field.value).toBe("See this");
    control.refuse = false;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save reply" })); });
    expect(control.saves).toMatchObject([{ body: "See this", attachments: [{ name: "plan.pdf" }] }]);
    expect(field.value).toBe("");
    expect(screen.queryByRole("button", { name: "Remove plan.pdf" })).toBeNull();
  });

  it("is the same draft wherever the place is shown, and offers only what is on", () => {
    const { port } = commentsPortStandIn(attachmentStoreStandIn());
    const { unmount } = render(<Box port={port} place="b" onSave={async () => true} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Reply" }), { target: { value: "Half" } });
    expect(screen.getByRole("button", { name: "Add a file or picture" })).toBeTruthy();
    unmount();
    render(<Box port={port} place="b" without={["attachments", "mentions"]} onSave={async () => true} />);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Reply" }).value).toBe("Half");
    expect(screen.queryByRole("button", { name: "Add a file or picture" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Mention an agent" })).toBeNull();
  });

  it("saves mention IDs into metadata.mentions and shows the renamed agent in DiscussionEntries", async () => {
    const { port, open } = commentsPortStandIn(null);
    const thread = open();
    let savedEntry: CommentEntryView | null = null;
    const onSave = vi.fn(async (text: string, files: readonly unknown[], picked?: readonly import("@/ui/features/mentions").StoredMention[]) => {
      savedEntry = await saveComment(port, thread.id, text, files as never, picked, "p1");
      return true;
    });

    const { unmount } = render(<Box port={port} place="rename-place" onSave={onSave} />);
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Reply" });
    fireEvent.change(field, { target: { value: "Check @re", selectionStart: 9 } });
    fireEvent.click(await screen.findByRole("option", { name: /reviewer/ }));
    expect(field.value).toBe("Check @reviewer ");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save reply" })); });

    expect(savedEntry).toBeTruthy();
    expect(savedEntry!.mentions).toEqual([
      { id: "a2", kind: "nexus-agent", label: "reviewer", projectId: "p1" },
    ]);
    unmount();

    // Agent a2 is renamed from "reviewer" to "auditor" -> DiscussionEntries renders the live name.
    const renamedPeople = [
      { key: "l1", label: "builder", seed: "a1", projectId: "p1", pm: false },
      { key: "l2", label: "auditor", seed: "a2", projectId: "p1", pm: false },
    ];
    render(<DiscussionEntries port={null} projectId={null} people={renamedPeople} entries={[savedEntry!]} />);
    expect(chips()).toEqual(["auditor"]);
    expect(screen.queryByText(/@reviewer/)).toBeNull();
  });
});
