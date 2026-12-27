// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { ChatComposerCommand } from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInBar as ComposerInput, describeDesigns } from "@/testing/composerDesigns";

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => null }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn().mockResolvedValue({ groups: [] }) }),
}));

const compact: ChatComposerCommand = {
  name: "compact",
  icon: "compact",
  acceptsAttachments: false,
  description: "Swap the conversation so far for a summary",
  argument: "[what to keep]",
  inputHint: "what to keep (optional)",
};
const model = { name: "model", description: "Change the model" };
const clear = { name: "clear", description: "Start over with an empty conversation" };

function renderComposer(
  items: readonly ChatComposerCommand[] = [compact, model, clear],
  options: {
    subtitle?: string;
    emptyMessage?: string;
    onSelect?: (command: ChatComposerCommand) => void;
  } = {},
) {
  const submit = vi.fn();
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "command-picker", scope: "primary" },
    transcript: { messages: [], rows: [] },
    composer: { submit },
    addOns: {
      commands: {
        label: "Commands for triage",
        ...(options.subtitle ? { subtitle: options.subtitle } : {}),
        ...(options.emptyMessage ? { emptyMessage: options.emptyMessage } : {}),
        ...(options.onSelect ? { onSelect: options.onSelect } : {}),
        items,
      },
    },
  });
  render(
    <ChatContractProvider contract={contract}>
      <ComposerInput />
    </ChatContractProvider>,
  );
  const textbox = screen.getByRole("textbox");
  return {
    textbox,
    submit,
    type: (text: string) => fireEvent.change(textbox, { target: { value: text } }),
    key: (key: string) => fireEvent.keyDown(textbox, { key }),
  };
}

describeDesigns("ComposerInput slash command picker", (design) => {
  afterEach(cleanup);

  it("opens the full lane catalog on / at the start and filters by prefix", () => {
    const composer = renderComposer();
    composer.type("explain /compact");
    expect(screen.queryByRole("listbox")).toBeNull();
    composer.type("/");
    expect(screen.getByRole("listbox", { name: "Commands for triage" })).toBeTruthy();
    expect(screen.getAllByRole("option")).toHaveLength(3);
    composer.type("/MO");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option", { name: /\/model/ })).toBeTruthy();
    composer.type("/unknown");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it.each(["Enter", "Tab"])("uses Up/Down and %s to fill the draft", (key) => {
    const composer = renderComposer();
    composer.type("/");
    composer.key("ArrowUp");
    expect(screen.getByRole("option", { name: /\/clear/ }).getAttribute("aria-selected")).toBe("true");
    composer.key("ArrowDown");
    composer.key("ArrowDown");
    expect(screen.getByRole("option", { name: /\/model/ }).getAttribute("aria-selected")).toBe("true");
    composer.key(key);
    expect(composer.textbox).toHaveProperty("value", "/model ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(composer.submit).not.toHaveBeenCalled();
  });

  it.each(["/compact", "/compact   ", "/compact keep x"])(
    "sends %j once on Enter",
    async (draft) => {
      const composer = renderComposer();
      composer.type(draft);
      await act(async () => composer.key("Enter"));
      expect(composer.submit).toHaveBeenCalledExactlyOnceWith({ text: draft });
      expect(composer.textbox).toHaveProperty("value", "");
      expect(screen.queryByRole("listbox")).toBeNull();
    },
  );

  it("fills a partial command on Enter and sends it on the next Enter", async () => {
    const composer = renderComposer();
    composer.type("/comp");
    composer.key("Enter");
    expect(composer.textbox).toHaveProperty("value", "/compact ");
    expect(composer.submit).not.toHaveBeenCalled();

    await act(async () => composer.key("Enter"));
    expect(composer.submit).toHaveBeenCalledExactlyOnceWith({ text: "/compact " });
    expect(composer.textbox).toHaveProperty("value", "");
  });

  it("still fills an exact command on Tab", () => {
    const composer = renderComposer();
    composer.type("/compact");
    composer.key("Tab");
    expect(composer.textbox).toHaveProperty("value", "/compact ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(composer.submit).not.toHaveBeenCalled();
  });

  it("sends an exact non-compact catalog command through the lane submit on Enter", async () => {
    const composer = renderComposer();
    composer.type("/clear");
    await act(async () => composer.key("Enter"));
    expect(composer.submit).toHaveBeenCalledExactlyOnceWith({ text: "/clear" });
    expect(composer.textbox).toHaveProperty("value", "");
  });

  it("closes on Escape without changing the draft", () => {
    const composer = renderComposer();
    composer.type("/mo");
    composer.key("Escape");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(composer.textbox).toHaveProperty("value", "/mo");
  });

  it("opens the same picker from the Add content menu", async () => {
    const composer = renderComposer();
    composer.type("/unknown");
    const addContent = screen.getByRole("button", { name: "Add content" });
    fireEvent.pointerDown(addContent, { button: 0, ctrlKey: false });
    fireEvent.click(addContent);
    fireEvent.click(screen.getByRole("menuitem", { name: design === "framed" ? /Command or skill/ : /Insert \/ command/ }));
    await screen.findByRole("listbox");
    expect(document.activeElement).toBe(composer.textbox);
    expect(composer.textbox).toHaveProperty("value", "/unknown");
    fireEvent.click(screen.getByRole("option", { name: /\/clear/ }));
    expect(composer.textbox).toHaveProperty("value", "/clear ");
  });

  it("shows Claude's note hint after picking compact and removes it once a note is typed", () => {
    const composer = renderComposer();
    composer.type("/c");
    composer.key("Enter");
    expect(composer.textbox).toHaveProperty("value", "/compact ");
    expect(screen.getByText("what to keep (optional)")).toBeTruthy();
    composer.type("/compact keep the decisions");
    expect(screen.queryByText("what to keep (optional)")).toBeNull();
  });

  it("shows Codex's hint after typing compact", () => {
    const composer = renderComposer([
      { ...compact, argument: undefined, inputHint: "no note for Codex · Enter" },
    ]);
    composer.type("/compact ");
    expect(screen.getByText("no note for Codex · Enter")).toBeTruthy();
  });

  it("shows Antigravity's disabled compact with its hover reason and skips it when picking", () => {
    const reason = "This agent can't compact from Lens.";
    const composer = renderComposer([
      { ...compact, description: "Not available for Antigravity", disabledReason: reason },
      model,
    ]);
    composer.type("/");
    const option = screen.getByRole("option", { name: /\/compact/ });
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(option.getAttribute("title")).toBe(reason);
    fireEvent.click(option);
    expect(composer.textbox).toHaveProperty("value", "/");
    composer.key("Enter");
    expect(composer.textbox).toHaveProperty("value", "/model ");
  });

  it("renders header subtitle, source icon tooltips, and Recent/All group headers", () => {
    const composer = renderComposer(
      [
        {
          name: "review",
          description: "Review changes",
          source: "builtin",
          sourceLabel: "Built-in command",
        },
        {
          name: "nexus-bus",
          description: "Read and send on the bus",
          source: "project",
          sourceLabel: "Project skill",
          recent: true,
        },
        {
          name: "mockup-review",
          description: "Revise mockups",
          source: "user",
          sourceLabel: "Your skill",
        },
        {
          name: "code-review",
          description: "Deep diff review",
          source: "plugin",
          sourceLabel: "Plugin skill",
          argument: "[depth]",
        },
      ],
      { subtitle: "Claude Code" },
    );

    composer.type("/");
    const menu = screen.getByTestId("composer-command-menu");
    expect(menu.textContent).toContain("Claude Code");
    expect(menu.textContent).toContain("Recent");
    expect(menu.textContent).toContain("All");

    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^\/nexus-bus/),
      expect.stringMatching(/^\/review/),
      expect.stringMatching(/^\/mockup-review/),
      expect.stringMatching(/^\/code-review\[depth\]/),
    ]);
    expect(screen.getByTitle("Built-in command")).toBeTruthy();
    expect(screen.getByTitle("Project skill")).toBeTruthy();
    expect(screen.getByTitle("Your skill")).toBeTruthy();
    expect(screen.getByTitle("Plugin skill")).toBeTruthy();
  });

  it("filters by name (prefix ahead of substring) and description, and calls onSelect on click, Enter, and Tab", () => {
    const onSelect = vi.fn();
    const composer = renderComposer(
      [
        { name: "deploy", description: "Deploy service to production" },
        { name: "quick-check", description: "Run review checks" },
        { name: "code-review", description: "Inspect diff" },
        { name: "review", description: "Review working tree" },
      ],
      { onSelect },
    );

    composer.type("/review");
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^\/review/),
      expect.stringMatching(/^\/code-review/),
      expect.stringMatching(/^\/quick-check/),
    ]);

    // Tab picks active item (review) and calls onSelect
    composer.key("Tab");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0].name).toBe("review");

    // Enter on partial match picks and calls onSelect
    composer.type("/depl");
    composer.key("Enter");
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect.mock.calls[1][0].name).toBe("deploy");

    // Click picks and calls onSelect
    composer.type("/");
    fireEvent.click(screen.getByRole("option", { name: /\/quick-check/ }));
    expect(onSelect).toHaveBeenCalledTimes(3);
    expect(onSelect.mock.calls[2][0].name).toBe("quick-check");
  });

  it("renders empty states for empty catalog (+ menu) and no-match typing (/foo) and closes on Esc or space", async () => {
    const emptyComposer = renderComposer([], {
      emptyMessage: "This agent has not reported any commands or skills.",
    });
    const addContent = screen.getByRole("button", { name: "Add content" });
    fireEvent.pointerDown(addContent, { button: 0, ctrlKey: false });
    fireEvent.click(addContent);
    fireEvent.click(screen.getByRole("menuitem", { name: design === "framed" ? /Command or skill/ : /Insert \/ command/ }));
    expect(
      await screen.findByText("This agent has not reported any commands or skills."),
    ).toBeTruthy();
    expect(screen.queryByRole("listbox")).toBeNull();
    emptyComposer.key("Escape");
    expect(screen.queryByTestId("composer-command-menu")).toBeNull();

    cleanup();

    const populated = renderComposer([model, clear]);
    populated.type("/foo");
    expect(screen.getByText("Nothing matches “/foo”.")).toBeTruthy();
    expect(screen.queryByRole("listbox")).toBeNull();
    populated.key("Escape");
    expect(screen.queryByTestId("composer-command-menu")).toBeNull();
    expect(populated.textbox).toHaveProperty("value", "/foo");

    populated.type("/foo ");
    expect(screen.queryByTestId("composer-command-menu")).toBeNull();
  });

  it("supports Codex $skill displayPrefix/insertText, opens on both / and $, and dispatches once", async () => {
    const codexSkill: ChatComposerCommand = {
      name: "nexus-bus",
      description: "Read and send on the bus",
      source: "project",
      sourceLabel: "Project skill",
      displayPrefix: "$",
      insertText: "$nexus-bus ",
    };
    const composer = renderComposer([compact, codexSkill], { subtitle: "Codex" });

    // Typing / shows both /compact and $nexus-bus
    composer.type("/");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^\/compact/),
      expect.stringMatching(/^\$nexus-bus/),
    ]);

    // Typing $ opens and filters only $-prefixed skills (excludes /compact)
    composer.type("$");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^\$nexus-bus/),
    ]);

    composer.type("$nex");
    composer.key("Enter");
    expect(composer.textbox).toHaveProperty("value", "$nexus-bus ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(composer.submit).not.toHaveBeenCalled();

    // Completing the prompt and pressing Enter dispatches once cleanly
    composer.type("$nexus-bus check inbox");
    await act(async () => composer.key("Enter"));
    expect(composer.submit).toHaveBeenCalledExactlyOnceWith({ text: "$nexus-bus check inbox" });

    // Unmatched $ query shows $ prefix in empty state
    composer.type("$nope");
    expect(screen.getByText("Nothing matches “$nope”.")).toBeTruthy();
  });

  it("does not open the command menu on $ when no $-prefixed skills exist, and inserts custom insertText", () => {
    const agySkill: ChatComposerCommand = {
      name: "hyperframes",
      description: "Build video compositions",
      source: "user",
      sourceLabel: "Your skill",
      displayPrefix: "/",
      insertText: "Use the hyperframes skill: ",
    };
    const composer = renderComposer([compact, agySkill]);

    composer.type("$100");
    expect(screen.queryByTestId("composer-command-menu")).toBeNull();

    composer.type("/hyper");
    composer.key("Tab");
    expect(composer.textbox).toHaveProperty("value", "Use the hyperframes skill: ");
  });
});
