// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { putCaretBack, takeChatStill, TranscriptStill } from "./TranscriptStill";

afterEach(cleanup);

function chat(text: string) {
  const { container } = render(<div>
    <div data-lens-copilot-messages="" className="lens-copilot__messages"><p id="p" data-chat-row-id="r1">One answer</p></div>
    <textarea className="lens-composer-input" defaultValue={text} />
  </div>);
  return container.firstElementChild as HTMLElement;
}

it("shows the chat as it stood, without any row that could be found twice", () => {
  const old = chat("");
  old.querySelector<HTMLElement>("[data-lens-copilot-messages]")!.scrollTop = 40;
  const still = { current: takeChatStill(old) };
  const { container } = render(<TranscriptStill still={still} />);
  const picture = container.querySelector<HTMLElement>(".lens-copilot__messages")!;
  expect(picture.textContent).toBe("One answer");
  expect(picture.scrollTop).toBe(40);
  expect(container.querySelector("[data-chat-row-id], [data-lens-copilot-messages], [id]")).toBeNull();
  expect(container.firstElementChild!.hasAttribute("inert")).toBe(true);
});

it("puts the caret back where one was writing, and takes nobody's focus otherwise", () => {
  const old = chat("half a sentence");
  const box = old.querySelector("textarea")!;
  box.focus();
  box.setSelectionRange(5, 7);
  const still = takeChatStill(old);
  const next = chat("half a sentence");
  putCaretBack(next, still);
  const now = next.querySelector("textarea")!;
  expect([document.activeElement === now, now.selectionStart, now.selectionEnd]).toEqual([true, 5, 7]);
  now.blur();
  putCaretBack(next, takeChatStill(old));
  expect(document.activeElement).toBe(document.body);
});

it("leaves out what was out of sight in a long list, and keeps the height of the list", () => {
  const { container } = render(<div>
    <div data-lens-copilot-messages=""><div style={{ blockSize: 9000 }}>
      {[-500, 100, 900].map((top, at) => <p key={top} data-index={at} data-top={top}>{`Row ${at}`}</p>)}
    </div></div>
  </div>);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const top = Number(this.getAttribute("data-top") ?? 0);
    return new DOMRect(0, top, 800, this.hasAttribute("data-top") ? 80 : 600);
  });
  const { messages } = takeChatStill(container.firstElementChild as HTMLElement);
  vi.restoreAllMocks();
  expect(messages!.textContent).toBe("Row 1");
  expect((messages!.firstElementChild as HTMLElement).style.blockSize).toBe((container.querySelector("[data-lens-copilot-messages] > div") as HTMLElement).style.blockSize);
});
