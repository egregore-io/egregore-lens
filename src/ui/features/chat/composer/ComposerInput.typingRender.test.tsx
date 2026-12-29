// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ComposerInBar, describeDesigns, openComposerMenu } from "@/testing/composerDesigns";
import { MentionsContext } from "@/ui/features/mentions";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerDraft } from "./ComposerDraft";
import { ComposerInput } from "./ComposerInput";

afterEach(cleanup);

describe("ComposerInput typing isolation", () => {
  it("does not re-render ComposerInput on ordinary prose letters once typing has started", () => {
    const draftStore = new ComposerDraft();
    const hasPendingContent = vi.fn(() => false);
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "typing-isolation", scope: "primary" },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit() {} },
    });
    Object.defineProperty(contract.core.composer, "hasPendingContent", {
      value: hasPendingContent,
      configurable: true,
    });
    render(
      <ChatContractProvider contract={contract}>
        <ComposerInput draftStore={draftStore} />
      </ChatContractProvider>,
    );
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    // First letter flips hasText false -> true so Send becomes enabled; wait one
    // extra edit so React's external-store snapshot settles, then every prose
    // letter updates only DraftTextarea.
    fireEvent.change(input, { target: { value: "H" } });
    fireEvent.change(input, { target: { value: "He" } });
    const settledRenders = hasPendingContent.mock.calls.length;
    expect(settledRenders).toBeGreaterThan(0);
    for (const value of [
      "Hel",
      "Hell",
      "Hello",
      "Hello ",
      "Hello w",
      "Hello wo",
      "Hello wor",
      "Hello worl",
      "Hello world",
      "Hello world ",
      "Hello world a",
      "Hello world ag",
      "Hello world aga",
      "Hello world agai",
      "Hello world again",
    ]) {
      fireEvent.change(input, { target: { value } });
    }
    expect(input.value).toBe("Hello world again");
    expect(hasPendingContent.mock.calls.length).toBe(settledRenders);
  });

  it("does not re-render ComposerInput while typing prose after a completed @mention or /path", () => {
    const draftStore = new ComposerDraft();
    const hasPendingContent = vi.fn(() => false);
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "typing-after-tokens", scope: "primary" },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit() {} },
    });
    Object.defineProperty(contract.core.composer, "hasPendingContent", {
      value: hasPendingContent,
      configurable: true,
    });
    render(
      <ChatContractProvider contract={contract}>
        <ComposerInput draftStore={draftStore} />
      </ChatContractProvider>,
    );
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    // Closed @mention earlier in the draft (quote or name followed by space).
    fireEvent.change(input, { target: { value: "Ask @alex about ", selectionStart: 16 } });
    fireEvent.change(input, { target: { value: "Ask @alex about t", selectionStart: 17 } });
    const afterMention = hasPendingContent.mock.calls.length;
    for (const value of [
      "Ask @alex about th",
      "Ask @alex about the",
      "Ask @alex about the ",
      "Ask @alex about the build",
      "Ask @alex about the build today",
    ]) {
      fireEvent.change(input, { target: { value, selectionStart: value.length } });
    }
    expect(hasPendingContent.mock.calls.length).toBe(afterMention);

    // Leading /path followed by prose must not keep redrawing ComposerInput.
    fireEvent.change(input, { target: { value: "/home/user/notes.md is ", selectionStart: 23 } });
    fireEvent.change(input, { target: { value: "/home/user/notes.md is o", selectionStart: 24 } });
    const afterPath = hasPendingContent.mock.calls.length;
    for (const value of [
      "/home/user/notes.md is ok",
      "/home/user/notes.md is okay",
      "/home/user/notes.md is okay and",
      "/home/user/notes.md is okay and clear",
    ]) {
      fireEvent.change(input, { target: { value, selectionStart: value.length } });
    }
    expect(hasPendingContent.mock.calls.length).toBe(afterPath);
  });

});

describeDesigns("ComposerInput Add content mention insertion", (design) => {
  it("keeps existing draft text when inserting an @ mention from Add content and picking a candidate", async () => {
    const draftStore = new ComposerDraft();
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: `typing-insert-mention-${design}`, scope: "primary" },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit() {} },
    });
    const mentionControl = {
      candidates: [{ key: "alex", label: "alex", seed: "alex", pm: false, projectId: null }],
      reachOf: () => ({ kind: "direct" as const, notifies: true }),
    };
    render(
      <ChatContractProvider contract={contract}>
        <MentionsContext.Provider value={mentionControl as never}>
          <ComposerInBar draftStore={draftStore} />
        </MentionsContext.Provider>
      </ChatContractProvider>,
    );
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "hello", selectionStart: 5 } });
    input.setSelectionRange(5, 5);
    const menu = await openComposerMenu("Add content");
    fireEvent.click(menu.getByRole("menuitem", { name: /insert @ mention|mention someone/i }));
    await waitFor(() => expect(draftStore.getSnapshot().text).toBe("hello @"));
    await waitFor(() => expect(screen.getByRole("option", { name: /alex/i })).toBeTruthy());
    fireEvent.keyDown(input, { key: "Enter" });
    expect(draftStore.getSnapshot().text).toBe("hello @alex ");
  });
});
