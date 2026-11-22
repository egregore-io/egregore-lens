// @vitest-environment jsdom
// The frame is generic: these tests mount it with a trivial counter element
// that knows nothing about questions.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INTERACTIVE_ELEMENT_ID_KEY,
  InteractiveElementDock,
  InteractiveElementTurn,
  InteractiveElementsProvider,
} from "./InteractiveElementFrame";
import {
  registerInteractiveElementType,
  type InteractiveElementInstance,
  type InteractiveElementType,
} from "./interactiveElementRegistry";
import { interactiveElementPins } from "./interactiveElementPins";
import { interactiveElementPreferences } from "./interactiveElementPreferences";
import { useChatRowReveal } from "@/ui/features/chat/lens-copilot/revealChatRow";

type CounterPayload = { label: string; active: boolean; pinned: boolean; canSend?: boolean; onDismiss?: () => void };

function CounterBody({ instance }: { instance: InteractiveElementInstance<CounterPayload> }) {
  const [count, setCount] = useState(0);
  return (
    <>
      <button type="button" onClick={() => setCount((value) => value + 1)}>
        {`${instance.payload.label} count ${count}`}
      </button>
      <button type="button" onClick={() => instance.host.sendPrompt?.(instance.id)}>Post counter</button>
      <output>{instance.host.sendPrompt ? "Sender available" : "Display only"}</output>
    </>
  );
}

const counterType: InteractiveElementType<CounterPayload> = {
  Render: CounterBody,
  useDescription: (instance) => ({
    title: instance.payload.label,
    glyph: "#",
    summary: instance.payload.active ? "waiting" : "done",
    active: instance.payload.active,
    canSend: instance.payload.canSend,
    defaultPinned: instance.payload.pinned,
    dismiss: instance.payload.onDismiss ? { label: `Dismiss ${instance.payload.label}`, run: instance.payload.onDismiss } : null,
  }),
};

const host = { ownerLabel: "test", sendPrompt: vi.fn(async () => {}) };

function counter(id: string, payload: Partial<CounterPayload> = {}): InteractiveElementInstance<CounterPayload> {
  return {
    id,
    type: "test.counter",
    ownerKey: "chat:test",
    rowId: `row-${id}`,
    payload: { label: `Counter ${id}`, active: true, pinned: false, ...payload },
    host,
    announcement: `Counter ${id} arrived`,
  };
}

function RevealListener({ listen }: { listen: (id: string) => void }) {
  const { subscribe } = useChatRowReveal();
  useEffect(() => subscribe(listen), [listen, subscribe]);
  return null;
}

function Chat({
  elements,
  onReveal,
  ownerKey = "chat:test",
}: {
  elements: InteractiveElementInstance[];
  onReveal?: (id: string) => void;
  ownerKey?: string;
}) {
  return (
    <InteractiveElementsProvider ownerKey={ownerKey} elements={elements}>
      {onReveal && <RevealListener listen={onReveal} />}
      <div data-testid="transcript">
        {elements.map((element) => (
          <InteractiveElementTurn
            key={element.id}
            role="assistant"
            content={`fallback ${element.id}`}
            metadata={{ [INTERACTIVE_ELEMENT_ID_KEY]: element.id }}
          />
        ))}
      </div>
      <div data-testid="bottom">
        <InteractiveElementDock />
        <textarea aria-label="Message composer" />
      </div>
    </InteractiveElementsProvider>
  );
}

let unregister: () => void;

beforeEach(() => {
  host.sendPrompt.mockClear();
  localStorage.clear();
  interactiveElementPins.reload();
  interactiveElementPreferences.reload();
  unregister = registerInteractiveElementType("test.counter", counterType);
});

afterEach(() => {
  cleanup();
  unregister();
  localStorage.clear();
  interactiveElementPins.reload();
});

const transcript = () => screen.getByTestId("transcript");
const dock = () => screen.getByTestId("interactive-element-dock");

describe("interactive element frame", () => {
  it("renders an element from its transcript row and never swallows an unknown row", () => {
    render(
      <InteractiveElementsProvider ownerKey="chat:test" elements={[counter("a")]}>
        <InteractiveElementTurn role="assistant" content="plain a" metadata={{ [INTERACTIVE_ELEMENT_ID_KEY]: "a" }} />
        <InteractiveElementTurn role="assistant" content="plain z" metadata={{ [INTERACTIVE_ELEMENT_ID_KEY]: "z" }} />
      </InteractiveElementsProvider>,
    );
    expect(screen.getByRole("group", { name: "Counter a" })).toBeTruthy();
    expect(screen.getByText("plain z")).toBeTruthy();
  });

  it("pins into the dock with one live copy, and unpins back to inline only", () => {
    render(<Chat elements={[counter("a")]} />);
    expect(within(transcript()).getByText("Counter a count 0")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Pinned interactive elements" })).toBeNull();

    fireEvent.click(within(transcript()).getByRole("button", { name: "Pin Counter a" }));
    const region = screen.getByRole("region", { name: "Pinned interactive elements" });
    expect(within(region).getByText("Counter a count 0")).toBeTruthy();
    // The transcript keeps a one-line stub: no second interactive copy.
    expect(within(transcript()).queryByText(/count/)).toBeNull();
    expect(within(transcript()).getByRole("button", { name: "Pin Counter a" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(within(region).getByRole("button", { name: "Pin Counter a" }));
    expect(screen.queryByRole("region", { name: "Pinned interactive elements" })).toBeNull();
    expect(within(transcript()).getByText("Counter a count 0")).toBeTruthy();
  });

  it("keeps the explicit pin choice across a restart and over the type default", () => {
    const first = render(<Chat elements={[counter("a"), counter("b", { pinned: true })]} />);
    expect(within(dock()).getByText("Counter b count 0")).toBeTruthy();
    fireEvent.click(within(transcript()).getByRole("button", { name: "Pin Counter a" }));
    fireEvent.click(within(dock()).getByRole("button", { name: "Next pinned element" }));
    fireEvent.click(within(dock()).getByRole("button", { name: "Pin Counter b" }));
    first.unmount();

    interactiveElementPins.reload();
    render(<Chat elements={[counter("a"), counter("b", { pinned: true })]} />);
    expect(within(dock()).getByText("Counter a count 0")).toBeTruthy();
    expect(within(dock()).queryByText("Counter b count 0")).toBeNull();
    expect(within(transcript()).getByText("Counter b count 0")).toBeTruthy();
  });

  it("shows one pinned element at a time with a pager, oldest first", () => {
    render(<Chat elements={[counter("a", { pinned: true }), counter("b", { pinned: true })]} />);
    expect(within(dock()).getAllByTestId("interactive-element-frame")).toHaveLength(1);
    expect(within(dock()).getByText("1 of 2")).toBeTruthy();
    expect(within(dock()).getByText("Counter a count 0")).toBeTruthy();
    fireEvent.click(within(dock()).getByRole("button", { name: "Next pinned element" }));
    expect(within(dock()).getByText("2 of 2")).toBeTruthy();
    expect(within(dock()).getByText("Counter b count 0")).toBeTruthy();
    expect(within(dock()).getAllByTestId("interactive-element-frame")).toHaveLength(1);
  });

  it("opens a pinned element in the dock from its transcript stub", () => {
    render(<Chat elements={[counter("a", { pinned: true }), counter("b", { pinned: true })]} />);
    fireEvent.click(within(transcript()).getByRole("button", { name: "Counter b" }));
    expect(within(dock()).getByText("Counter b count 0")).toBeTruthy();
  });

  it("collapses with the caret and with Escape, consuming the Escape and keeping focus in the frame", () => {
    render(<Chat elements={[counter("a")]} />);
    const frame = within(transcript()).getByRole("group", { name: "Counter a" });
    fireEvent.click(within(frame).getByRole("button", { name: "Collapse Counter a" }));
    expect(within(frame).queryByText(/count/)).toBeNull();
    fireEvent.click(within(frame).getByRole("button", { name: "Expand Counter a" }));

    const body = within(frame).getByText("Counter a count 0");
    body.focus();
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      body.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(within(frame).queryByText(/count/)).toBeNull();
    expect(document.activeElement).toBe(within(frame).getByRole("button", { name: "Counter a" }));
  });

  it("keeps the collapse choice when moving an element between the transcript and dock", () => {
    render(<Chat elements={[counter("fold")]} />);
    fireEvent.click(within(transcript()).getByRole("button", { name: "Collapse Counter fold" }));
    fireEvent.click(within(transcript()).getByRole("button", { name: "Pin Counter fold" }));
    expect(within(dock()).queryByText("Counter fold count 0")).toBeNull();
    fireEvent.click(within(dock()).getByRole("button", { name: "Expand Counter fold" }));
    fireEvent.click(within(dock()).getByRole("button", { name: "Pin Counter fold" }));
    expect(within(transcript()).getByText("Counter fold count 0")).toBeTruthy();
  });

  it("jumps to the source row from the dock", () => {
    const seen: string[] = [];
    render(<Chat elements={[counter("a", { pinned: true })]} onReveal={(rowId) => seen.push(rowId)} />);
    fireEvent.click(within(dock()).getByRole("button", { name: "Jump to message" }));
    expect(seen).toEqual(["row-a"]);
  });

  it("provides local dismissal for every element and never posts from dismiss", async () => {
    const onDismiss = vi.fn();
    render(<Chat elements={[counter("a", { onDismiss }), counter("b")]} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss Counter a" }));
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss Counter b" }));
    expect(screen.queryByText("Counter b count 0")).toBeNull();
    expect(host.sendPrompt).not.toHaveBeenCalled();
  });

  it("gives sterile bodies no sender and persists an override per element across placements", () => {
    const a = { ...counter("mode-a", { canSend: true }), mode: "sterile" as const };
    const b = counter("mode-b", { canSend: true });
    const view = render(<Chat elements={[a, b]} />);
    const groupA = () => within(screen.getByRole("group", { name: "Counter mode-a" }));
    expect(groupA().getByText("Display only")).toBeTruthy();
    fireEvent.click(groupA().getByRole("button", { name: "Post counter" }));
    expect(host.sendPrompt).not.toHaveBeenCalled();
    expect(within(screen.getByRole("group", { name: "Counter mode-b" })).getByText("Sender available")).toBeTruthy();
    fireEvent.click(groupA().getByRole("button", { name: "Sterile" }));
    fireEvent.click(groupA().getByRole("button", { name: "Pin Counter mode-a" }));
    const pinned = () => within(dock());
    expect(pinned().getByRole("button", { name: "Interactive" })).toBeTruthy();
    expect(host.sendPrompt).not.toHaveBeenCalled();
    fireEvent.click(pinned().getByRole("button", { name: "Post counter" }));
    expect(host.sendPrompt.mock.calls).toEqual([["mode-a"]]);
    view.unmount();
    interactiveElementPreferences.reload();
    render(<Chat elements={[a, b]} />);
    fireEvent.click(pinned().getByRole("button", { name: "Interactive" }));
    expect(pinned().getByText("Display only")).toBeTruthy();
    fireEvent.click(pinned().getByRole("button", { name: "Post counter" }));
    expect(host.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("disables the mode switch for a display-only type and when the owner has no send path", () => {
    render(<Chat elements={[counter("static"), { ...counter("read-only", { canSend: true }), host: { ownerLabel: "reader" } }]} />);
    for (const title of ["Counter static", "Counter read-only"]) {
      const frame = within(screen.getByRole("group", { name: title }));
      expect(frame.getByText("Display only")).toBeTruthy();
      expect((frame.getByRole("button", { name: "Sterile" }) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("moves a manually pinned element back to its source row when it resolves", () => {
    const view = render(<Chat elements={[counter("resolved")]} />);
    fireEvent.click(within(transcript()).getByRole("button", { name: "Pin Counter resolved" }));
    view.rerender(<Chat elements={[counter("resolved", { active: false })]} />);
    expect(screen.queryByRole("region", { name: "Pinned interactive elements" })).toBeNull();
    const row = within(transcript());
    expect(row.getByText("done")).toBeTruthy();
    expect(row.getByRole("button", { name: "Expand Counter resolved" })).toBeTruthy();
  });

  it("revokes a previously rendered sender when toggled sterile or switched to a different owner", async () => {
    const senders = new Map<string, (text: string) => Promise<void>>();
    const remove = registerInteractiveElementType("test.sender", {
      useDescription: () => ({ title: "Sender", glyph: "#", canSend: true, active: true, defaultPinned: true }),
      Render: ({ instance }) => {
        if (instance.host.sendPrompt) senders.set(instance.ownerKey, instance.host.sendPrompt);
        return null;
      },
    });
    try {
      const first = { ...counter("reuse"), type: "test.sender" };
      const view = render(<Chat elements={[first]} />);
      const captured = senders.get(first.ownerKey)!;
      fireEvent.click(within(dock()).getByRole("button", { name: "Interactive" }));
      await expect(captured("late")).rejects.toThrow();
      fireEvent.click(within(dock()).getByRole("button", { name: "Sterile" }));
      const second = { ...first, ownerKey: "chat:other" };
      view.rerender(<Chat elements={[second]} ownerKey={second.ownerKey} />);
      await expect(captured("late")).rejects.toThrow();
      expect(host.sendPrompt).not.toHaveBeenCalled();
      await senders.get(second.ownerKey)!("current");
      expect(host.sendPrompt).toHaveBeenCalledWith("current");
    } finally {
      cleanup();
      remove();
    }
  });

  it("announces new elements politely and never takes focus from the composer", () => {
    const view = render(<Chat elements={[counter("a")]} />);
    const status = within(screen.getByTestId("bottom")).getByRole("status");
    expect(status.textContent).toBe("");
    const composer = screen.getByRole("textbox", { name: "Message composer" });
    composer.focus();
    view.rerender(<Chat elements={[counter("a"), counter("b", { pinned: true })]} />);
    expect(status.textContent).toBe("Counter b arrived");
    expect(document.activeElement).toBe(composer);
  });

  it("refuses a second, different definition for a type name", () => {
    expect(() => registerInteractiveElementType("test.counter", { ...counterType })).toThrow(/already registered/);
    const again = registerInteractiveElementType("test.counter", counterType);
    again();
    // The original registration still renders.
    render(<Chat elements={[counter("a")]} />);
    expect(screen.getByRole("group", { name: "Counter a" })).toBeTruthy();
  });
});
