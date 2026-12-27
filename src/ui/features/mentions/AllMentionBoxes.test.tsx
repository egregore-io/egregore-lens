// @vitest-environment jsdom
// Unified behavioral test: verifies the exact same @mention interaction (type @,
// list opens with candidates, filter by typing, Enter picks, Escape closes) across
// every migrated Lens text box and an external @lens/plugin box with a custom kind.
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  MentionField,
  MentionsContext,
  type CommentMentionControl,
  type MentionCandidate,
} from "./index";
import { ReplyField } from "@/ui/features/chat/quotes/ReplyField";
import { TaskTextField } from "@/ui/extensions/action-board/ActionBoardTaskOpen";
import {
  MentionField as PluginMentionField,
  type MentionKindProvider,
} from "@/plugin";

afterEach(cleanup);

const scout: MentionCandidate = {
  key: "link-scout",
  label: "scout",
  seed: "a_scout",
  pm: true,
  projectId: "p_1",
};

const rover: MentionCandidate = {
  key: "link-rover",
  label: "rover",
  seed: "a_rover",
  pm: false,
  projectId: "p_1",
};

const sharedControl: CommentMentionControl = {
  candidates: [scout, rover],
  reachOf: () => ({ notified: true, reason: null }),
};

function typeAtAndPick(textbox: HTMLTextAreaElement, expectedAfterPick: string) {
  fireEvent.change(textbox, { target: { value: "Ask @", selectionStart: 5 } });
  expect(screen.getByRole("listbox", { name: "Mention an agent" })).toBeTruthy();
  expect(screen.getByRole("option", { name: /scout/ })).toBeTruthy();
  expect(screen.getByRole("option", { name: /rover/ })).toBeTruthy();

  // Filter by typing "ro"
  fireEvent.change(textbox, { target: { value: "Ask @ro", selectionStart: 7 } });
  const options = screen.getAllByRole("option");
  expect(options).toHaveLength(1);
  expect(options[0]!.textContent).toContain("rover");

  // Enter picks the active option
  fireEvent.keyDown(textbox, { key: "Enter" });
  expect(textbox.value).toBe(expectedAfterPick);
  expect(screen.queryByRole("listbox")).toBeNull();

  // Typing @ again and pressing Escape closes without changing text
  const nextVal = `${expectedAfterPick}@`;
  fireEvent.change(textbox, { target: { value: nextVal, selectionStart: nextVal.length } });
  expect(screen.getByRole("listbox")).toBeTruthy();
  fireEvent.keyDown(textbox, { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();
}

describe("unified @mention behavior across every text box", () => {
  const cases: Array<{ name: string; renderBox: () => ReactNode; label: string }> = [
    {
      name: "core MentionField",
      label: "Core box",
      renderBox: () => {
        function Box() {
          const [value, setValue] = useState("");
          return <MentionField label="Core box" value={value} onChange={setValue} control={sharedControl} />;
        }
        return <Box />;
      },
    },
    {
      name: "chat ReplyField via MentionsContext",
      label: "Reply box",
      renderBox: () => {
        function Box() {
          const [value, setValue] = useState("");
          return (
            <MentionsContext.Provider value={sharedControl}>
              <ReplyField aria-label="Reply box" value={value} onAnswer={setValue} />
            </MentionsContext.Provider>
          );
        }
        return <Box />;
      },
    },
    {
      name: "task/ticket TaskTextField via MentionsContext",
      label: "Description",
      renderBox: () => {
        function Box() {
          const [value, setValue] = useState("");
          return (
            <MentionsContext.Provider value={sharedControl}>
              <TaskTextField
                label="Description"
                placeholder="Describe"
                value={value}
                onChange={setValue}
                onSave={vi.fn()}
                onCancel={vi.fn()}
              />
            </MentionsContext.Provider>
          );
        }
        return <Box />;
      },
    },
    {
      name: "external @lens/plugin MentionField with custom kind",
      label: "External plugin box",
      renderBox: () => {
        const customKind: MentionKindProvider = {
          id: "file",
          label: "Files",
          candidates: [
            { key: "doc-1", label: "notes.md", seed: "doc-1", pm: false, projectId: "p_1" },
          ],
        };
        function Box() {
          const [value, setValue] = useState("");
          return (
            <PluginMentionField
              label="External plugin box"
              value={value}
              onChange={setValue}
              control={sharedControl}
              kinds={[customKind]}
            />
          );
        }
        return <Box />;
      },
    },
  ];

  for (const { name, renderBox, label } of cases) {
    it(`works identically in ${name}`, () => {
      render(<>{renderBox()}</>);
      const textbox = screen.getByRole("textbox", { name: label }) as HTMLTextAreaElement;
      typeAtAndPick(textbox, "Ask @rover ");
    });
  }
});
