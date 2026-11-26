// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TabStrip } from "./TabStrip";

afterEach(() => cleanup());

describe("TabStrip", () => {
  it("owns the complete visual tab shell and its trailing action", () => {
    render(
      <TabStrip
        activeId="a"
        ariaLabel="Documents"
        items={[
          {
            action: (
              <button aria-label="Close A" type="button">
                ×
              </button>
            ),
            id: "a",
            label: "A",
          },
        ]}
        onSelect={vi.fn()}
        trailingAction={
          <button aria-label="Add document" type="button">
            +
          </button>
        }
      />,
    );

    const strip = screen.getByRole("tablist", { name: "Documents" });
    const close = screen.getByRole("button", { name: "Close A" });
    expect(close.parentElement?.getAttribute("data-active")).toBe("true");
    expect(strip.lastElementChild).toBe(
      screen.getByRole("button", { name: "Add document" }),
    );
  });
});

type DocumentId = "Brief" | "Notes" | "Logs";
const initialDocuments: readonly DocumentId[] = ["Brief", "Notes", "Logs"];

function Documents({ initial, onClose, disabled, onOuterKey }: {
  initial: DocumentId;
  onClose?: (id: string) => void;
  disabled?: DocumentId;
  onOuterKey: () => void;
}) {
  const [documents, setDocuments] = useState(initialDocuments);
  const [selected, setSelected] = useState<string>(initial);
  function close(id: string) {
    onClose?.(id);
    const surviving = documents.filter(documentId => documentId !== id);
    setDocuments(surviving);
    if (selected === id) setSelected(surviving[0]!);
  }
  return <section onKeyDown={onOuterKey}>
    <TabStrip ariaLabel="Documents" activeId={selected} onSelect={setSelected}
      onClose={onClose ? close : undefined}
      items={documents.map(id => ({
        id, label: id, disabled: id === disabled,
        action: <button aria-label={`Details for ${id}`}>Details</button>,
      }))}
      trailingAction={<button>Add document</button>} />
    <article key={selected} aria-label={selected}>{selected} body</article>
  </section>;
}

describe("TabStrip close shortcuts", () => {
  it("closes only one selected tab per press while focus stays on the strip action", () => {
    const closed = vi.fn();
    const outer = vi.fn();
    render(<Documents initial="Notes" onClose={closed} onOuterKey={outer} />);
    const action = screen.getByRole("button", { name: "Add document" });
    action.focus();
    const key = { key: "w", code: "KeyW", metaKey: true };
    fireEvent.keyDown(action, key);
    expect(document.activeElement).toBe(action);
    expect(closed.mock.calls).toEqual([["Notes"]]);
    expect(fireEvent.keyDown(action, { ...key, repeat: true })).toBe(false);
    expect(closed.mock.calls).toEqual([["Notes"]]);
    expect(outer).not.toHaveBeenCalled();

    fireEvent.keyUp(action, key);
    fireEvent.keyDown(action, key);
    expect(closed.mock.calls).toEqual([["Notes"], ["Brief"]]);
    expect(screen.getByRole("article", { name: "Logs" })).toBeTruthy();
  });

  it.each([
    { selected: "Notes", focus: "Logs", close: "Logs" },
    { selected: "Logs", focus: "Notes", close: "Notes" },
    { selected: "Notes", focus: "Details for Logs", close: "Logs" },
    { selected: "Notes", focus: "Add document", close: "Notes" },
  ] as const)("routes Ctrl+W from $focus while $selected is selected", ({ selected, focus, close }) => {
    const closed = vi.fn();
    const outer = vi.fn();
    render(<Documents initial={selected} onClose={closed} onOuterKey={outer} />);
    const originalBody = screen.getByRole("article", { name: selected });
    const target = screen.queryByRole("tab", { name: focus }) ?? screen.getByRole("button", { name: focus });
    target.focus();
    expect(document.activeElement).toBe(target);
    expect(screen.getByRole("tab", { name: selected }).getAttribute("aria-selected")).toBe("true");
    expect(fireEvent.keyDown(target, { key: "w", ctrlKey: true })).toBe(false);

    expect(closed).toHaveBeenCalledExactlyOnceWith(close);
    expect(outer).not.toHaveBeenCalled();
    expect(screen.getAllByRole("tab").map(tab => tab.textContent))
      .toEqual(initialDocuments.filter(id => id !== close));
    const displayed = selected === close ? "Brief" : selected;
    expect(screen.getByRole("tab", { name: displayed }).getAttribute("aria-selected")).toBe("true");
    const body = screen.getByRole("article", { name: displayed });
    expect(body.textContent).toBe(displayed + " body");
    if (selected !== close) expect(body).toBe(originalBody);
  });

  it.each([
    { policy: "fixed", selected: "Notes", focus: "Logs" },
    { policy: "fixed", selected: "Notes", focus: "Add document" },
    { policy: "disabled", selected: "Notes", focus: "Details for Logs" },
    { policy: "disabled", selected: "Logs", focus: "Add document" },
  ] as const)("keeps the $policy shortcut local when $selected is selected and focus is on $focus", ({ policy, selected, focus }) => {
    const closed = vi.fn();
    const outer = vi.fn();
    render(<Documents initial={selected} onClose={policy === "fixed" ? undefined : closed}
      disabled={policy === "disabled" ? "Logs" : undefined} onOuterKey={outer} />);
    const body = screen.getByRole("article", { name: selected });
    const target = screen.queryByRole("tab", { name: focus }) ?? screen.getByRole("button", { name: focus });
    target.focus();
    expect(document.activeElement).toBe(target);
    if (policy === "disabled") expect(screen.getByRole("tab", { name: "Logs" }).hasAttribute("disabled")).toBe(true);
    expect(fireEvent.keyDown(target, { key: "w", metaKey: true })).toBe(false);
    expect(closed).not.toHaveBeenCalled();
    expect(outer).not.toHaveBeenCalled();
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(screen.getByRole("tab", { name: selected }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("article", { name: selected })).toBe(body);
  });
});
