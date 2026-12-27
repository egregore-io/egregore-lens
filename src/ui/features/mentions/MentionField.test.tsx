// @vitest-environment jsdom
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  MentionButton,
  MentionField,
  applyLiveMentionNames,
  type CommentMentionControl,
  type MentionCandidate,
  type MentionFieldHandle,
  type StoredMention,
} from "./index";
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

const control: CommentMentionControl = {
  candidates: [scout, rover],
  owner: scout,
  reachOf: (key) => (key === rover.key ? { notified: false, reason: "rover is offline" } : { notified: true, reason: null }),
};

describe("MentionField", () => {
  it("opens from MentionButton, picks without clicking below, forwards keys/paste, and exposes handle", () => {
    const onUnderlyingClick = vi.fn();
    const onKeyDown = vi.fn();
    const onPaste = vi.fn();
    let exposed: MentionFieldHandle | null = null;

    function Harness() {
      const [value, setValue] = useState("");
      const ref = useRef<MentionFieldHandle | null>(null);
      return (
        <div onClick={onUnderlyingClick}>
          <MentionField
            ref={(handle) => {
              ref.current = handle;
              exposed = handle;
            }}
            label="Comment"
            placeholder="Write a comment"
            value={value}
            onChange={setValue}
            control={control}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          <MentionButton fieldRef={ref} />
        </div>
      );
    }

    render(<Harness />);
    const textarea = screen.getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement;
    expect((exposed as MentionFieldHandle | null)?.element).toBe(textarea);

    fireEvent.click(screen.getByRole("button", { name: "Mention an agent" }));
    expect(textarea.value).toBe("@");
    const option = screen.getByRole("option", { name: /rover/ });

    onUnderlyingClick.mockClear();
    fireEvent.click(option);
    expect(textarea.value).toBe("@rover ");
    expect(onUnderlyingClick).not.toHaveBeenCalled();

    // Unreached hint under the field
    expect(screen.getByRole("status").textContent).toContain("rover is offline");

    // Keys outside the list pass through to caller (e.g. Ctrl+Enter)
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onKeyDown).toHaveBeenCalledTimes(1);

    // Paste passes through to caller
    fireEvent.paste(textarea);
    expect(onPaste).toHaveBeenCalledTimes(1);
  });

  it("distinguishes same-name agents across computers and emits exact IDs in onMentionsChange", () => {
    const scoutLocal: MentionCandidate = {
      key: "link-scout-local",
      label: "scout",
      seed: "a_scout_local",
      pm: false,
      projectId: "p_1",
      node: "linux-box",
    };
    const scoutRemote: MentionCandidate = {
      key: "link-scout-remote",
      label: "scout",
      seed: "a_scout_remote",
      pm: false,
      projectId: "p_1",
      node: "mac-studio",
    };
    const sameNameControl: CommentMentionControl = {
      candidates: [scoutLocal, scoutRemote],
      reachOf: () => ({ notified: true, reason: null }),
    };

    let latestMentions: readonly StoredMention[] = [];
    function Harness() {
      const [value, setValue] = useState("");
      const ref = useRef<MentionFieldHandle | null>(null);
      return (
        <>
          <MentionField
            ref={ref}
            label="Note"
            value={value}
            onChange={setValue}
            onMentionsChange={(mentions) => {
              latestMentions = mentions;
            }}
            control={sameNameControl}
          />
          <MentionButton fieldRef={ref} />
        </>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Mention an agent" }));
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]!.textContent).toContain("linux-box");
    expect(options[1]!.textContent).toContain("mac-studio");

    fireEvent.click(options[1]!);
    expect(latestMentions).toEqual([
      {
        id: "a_scout_remote",
        kind: "agent",
        label: "scout",
        start: 0,
        end: 6,
        node: "mac-studio",
      },
    ]);

    // When the remote agent is later renamed, old text shows its new live name; when gone, keeps written name.
    const renamed = applyLiveMentionNames("@scout please check", latestMentions, {
      candidates: [{ ...scoutRemote, label: "scout-renamed" }],
    });
    expect(renamed).toBe("@scout-renamed please check");

    const deleted = applyLiveMentionNames("@scout please check", latestMentions, {
      candidates: [],
    });
    expect(deleted).toBe("@scout please check");
  });

  it("allows an external plugin to use MentionField from @lens/plugin with a custom kind", () => {
    const fileKind: MentionKindProvider = {
      id: "file",
      label: "Files",
      candidates: [
        { key: "doc-readme", label: "readme.md", seed: "doc-readme", pm: false, projectId: "p_1", note: "Project overview" },
      ],
    };

    let pickedMentions: readonly StoredMention[] = [];
    function ExternalPluginBox() {
      const [value, setValue] = useState("");
      const ref = useRef<MentionFieldHandle | null>(null);
      return (
        <>
          <PluginMentionField
            ref={ref}
            label="Plugin note"
            value={value}
            onChange={setValue}
            onMentionsChange={(mentions) => {
              pickedMentions = mentions;
            }}
            kinds={[fileKind]}
          />
          <MentionButton fieldRef={ref} />
        </>
      );
    }

    render(<ExternalPluginBox />);
    fireEvent.click(screen.getByRole("button", { name: "Mention an agent" }));
    expect(screen.getByRole("group", { name: "Files" })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /readme\.md/ }));
    expect((screen.getByRole("textbox", { name: "Plugin note" }) as HTMLTextAreaElement).value).toBe("@readme.md ");
    expect(pickedMentions).toEqual([
      {
        id: "doc-readme",
        kind: "file",
        label: "readme.md",
        start: 0,
        end: 10,
      },
    ]);
  });

  it("preserves the second same-name agent ID when text is typed or deleted before it, or another mention is picked before it", () => {
    const duplicateControl: CommentMentionControl = {
      candidates: [
        { key: "local-scout", label: "Scout", seed: "agent-scout-1", pm: false, projectId: "p_1", section: "project" },
        { key: "remote-scout", label: "Scout", seed: "agent-scout-2", pm: false, projectId: "p_1", node: "builder", section: "project" },
      ],
      reachOf: () => ({ notified: true, reason: null }),
    };

    let latestMentions: readonly StoredMention[] = [];
    function DuplicateField() {
      const [value, setValue] = useState("");
      return (
        <MentionField
          label="Duplicate test"
          value={value}
          onChange={setValue}
          onMentionsChange={(m) => { latestMentions = m; }}
          control={duplicateControl}
          showStatus={false}
        />
      );
    }

    const { container } = render(<DuplicateField />);
    // No extra wrapper div when wrapperClassName is absent and showStatus is false.
    expect(container.firstElementChild?.tagName).toBe("SPAN");
    expect(container.firstElementChild?.classList.contains("lens-comments-mention-field")).toBe(true);

    const field = screen.getByRole("textbox", { name: "Duplicate test" }) as HTMLTextAreaElement;

    // Pick the second Scout (agent-scout-2).
    fireEvent.change(field, { target: { value: "@Sc", selectionStart: 3 } });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    fireEvent.click(options[1]!);
    expect(field.value).toBe("@Scout ");
    expect(latestMentions).toMatchObject([{ id: "agent-scout-2", label: "Scout", start: 0, end: 6 }]);

    // 1. Type text before the mention -> agent-scout-2 shifts right and keeps its ID.
    fireEvent.change(field, { target: { value: "Please @Scout ", selectionStart: 7 } });
    expect(latestMentions).toMatchObject([{ id: "agent-scout-2", label: "Scout", start: 7, end: 13 }]);

    // 2. Delete text before the mention -> agent-scout-2 shifts left and keeps its ID.
    fireEvent.change(field, { target: { value: "Hi @Scout ", selectionStart: 3 } });
    expect(latestMentions).toMatchObject([{ id: "agent-scout-2", label: "Scout", start: 3, end: 9 }]);

    // 3. Pick a second mention (first Scout, agent-scout-1) before the existing one -> both keep distinct IDs.
    fireEvent.change(field, { target: { value: "@Sc Hi @Scout ", selectionStart: 3 } });
    const optionsAgain = screen.getAllByRole("option");
    fireEvent.click(optionsAgain[0]!);
    expect(field.value).toBe("@Scout Hi @Scout ");
    expect(latestMentions).toMatchObject([
      { id: "agent-scout-1", label: "Scout", start: 0, end: 6 },
      { id: "agent-scout-2", label: "Scout", start: 10, end: 16 },
    ]);
  });
});
