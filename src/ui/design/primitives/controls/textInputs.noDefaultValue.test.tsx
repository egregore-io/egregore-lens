// @vitest-environment jsdom
import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Input } from "./Input";
import { Textarea } from "./Textarea";

function spyDefaultValueWrites(proto: object) {
  const desc = Object.getOwnPropertyDescriptor(proto, "defaultValue")!;
  let writes = 0;
  Object.defineProperty(proto, "defaultValue", {
    ...desc,
    set(value: string) {
      writes += 1;
      return desc.set!.call(this, value);
    },
  });
  return {
    get count() {
      return writes;
    },
    restore() {
      Object.defineProperty(proto, "defaultValue", desc);
    },
  };
}

describe("shared Textarea and Input no-defaultValue sync", () => {
  const restorers: Array<() => void> = [];

  afterEach(() => {
    while (restorers.length) restorers.pop()!();
    vi.restoreAllMocks();
  });

  it("avoids defaultValue writes on controlled Textarea and plain text Input", () => {
    const taSpy = spyDefaultValueWrites(HTMLTextAreaElement.prototype);
    const inSpy = spyDefaultValueWrites(HTMLInputElement.prototype);
    restorers.push(() => taSpy.restore(), () => inSpy.restore());

    function Harness() {
      const [ta, setTa] = useState("");
      const [tx, setTx] = useState("");
      const [sr, setSr] = useState("");
      return (
        <>
          <Textarea aria-label="notes" value={ta} onChange={(e) => setTa(e.target.value)} />
          <Input aria-label="title" value={tx} onChange={(e) => setTx(e.target.value)} />
          <Input aria-label="find" type="search" value={sr} onChange={(e) => setSr(e.target.value)} />
        </>
      );
    }

    render(<Harness />);
    const notes = screen.getByLabelText("notes") as HTMLTextAreaElement;
    const title = screen.getByLabelText("title") as HTMLInputElement;
    const find = screen.getByLabelText("find") as HTMLInputElement;

    for (const next of ["a", "ab", "abc", "abcd"]) {
      fireEvent.change(notes, { target: { value: next } });
      fireEvent.change(title, { target: { value: next } });
      fireEvent.change(find, { target: { value: next } });
    }
    expect(notes.value).toBe("abcd");
    expect(title.value).toBe("abcd");
    expect(find.value).toBe("abcd");
    expect(taSpy.count).toBe(0);
    expect(inSpy.count).toBe(0);
  });

  it("keeps password, number, and date inputs on standard React controlled behavior", () => {
    const inSpy = spyDefaultValueWrites(HTMLInputElement.prototype);
    restorers.push(() => inSpy.restore());

    function Harness() {
      const [pw, setPw] = useState("");
      const [num, setNum] = useState("1");
      const [dt, setDt] = useState("2026-12-29");
      return (
        <>
          <Input aria-label="pw" type="password" value={pw} onChange={(e) => setPw(e.target.value)} />
          <Input aria-label="num" type="number" value={num} onChange={(e) => setNum(e.target.value)} />
          <Input aria-label="dt" type="date" value={dt} onChange={(e) => setDt(e.target.value)} />
        </>
      );
    }

    render(<Harness />);
    const pw = screen.getByLabelText("pw") as HTMLInputElement;
    const num = screen.getByLabelText("num") as HTMLInputElement;
    const dt = screen.getByLabelText("dt") as HTMLInputElement;

    fireEvent.change(pw, { target: { value: "secret" } });
    fireEvent.change(num, { target: { value: "42" } });
    fireEvent.change(dt, { target: { value: "2026-12-30" } });
    expect(pw.value).toBe("secret");
    expect(num.value).toBe("42");
    expect(dt.value).toBe("2026-12-30");
    // Standard controlled React writes defaultValue on these non-text-entry types.
    expect(inSpy.count).toBeGreaterThan(0);
  });

  it("preserves mid-text caret on external updates and accepts autofill", () => {
    let setExternal!: (next: string) => void;
    function Harness() {
      const [v, setV] = useState("hello world");
      setExternal = setV;
      return <Textarea aria-label="box" value={v} onChange={(e) => setV(e.target.value)} />;
    }

    render(<Harness />);
    const box = screen.getByLabelText("box") as HTMLTextAreaElement;
    box.focus();
    box.setSelectionRange(5, 5);
    act(() => setExternal("hello big world"));
    expect(box.value).toBe("hello big world");
    expect(box.selectionStart).toBe(5);
    expect(box.selectionEnd).toBe(5);

    // Autofill mutates node.value and dispatches input.
    fireEvent.change(box, { target: { value: "autofilled text" } });
    expect(box.value).toBe("autofilled text");
  });

  it("reconciles IME composition end and form reset with React state", async () => {
    let setExternal!: (next: string) => void;
    function Harness() {
      const [v, setV] = useState("unsent");
      setExternal = setV;
      return (
        <form data-testid="f">
          <Textarea aria-label="ime" value={v} onChange={(e) => setV(e.target.value)} onValueReconcile={setV} />
          <Textarea aria-label="strict" value={v} onChange={(e) => setV(e.target.value)} />
        </form>
      );
    }

    render(<Harness />);
    const ime = screen.getByLabelText("ime") as HTMLTextAreaElement;
    const strict = screen.getByLabelText("strict") as HTMLTextAreaElement;

    fireEvent.compositionStart(ime);
    fireEvent.change(ime, { target: { value: "か" } });
    act(() => setExternal("external"));
    // External update must NOT overwrite active IME composition.
    expect(ime.value).toBe("か");
    fireEvent.compositionEnd(ime);
    expect(ime.value).toBe("か");
    expect(strict.value).toBe("か");

    // Reset without parent clearing reconciles via onValueReconcile (ime) or restores prop (strict).
    const form = screen.getByTestId("f") as HTMLFormElement;
    await act(async () => {
      form.reset();
      await Promise.resolve();
    });
    expect(ime.value).toBe("");
    expect(strict.value).toBe("");
  });

  it("stays empty when the owner clears it while a phone keyboard still composes", () => {
    let send!: () => void;
    function Harness() {
      const [v, setV] = useState("");
      send = () => setV("");
      return <Textarea aria-label="message" value={v} onChange={(e) => setV(e.target.value)} onValueReconcile={setV} />;
    }

    render(<Harness />);
    const box = screen.getByLabelText("message") as HTMLTextAreaElement;
    fireEvent.compositionStart(box);
    fireEvent.change(box, { target: { value: "hello" } });
    act(() => send());
    expect(box.value).toBe("");
    fireEvent.compositionEnd(box);
    expect(box.value).toBe("");

    fireEvent.compositionStart(box);
    fireEvent.change(box, { target: { value: "next" } });
    expect(box.value).toBe("next");
  });

  it("reconciles rejected or normalized edits when controlled prop value stays identical", async () => {
    function Harness() {
      const [title, setTitle] = useState("Plan");
      return (
        <Textarea
          aria-label="idea-title"
          value={`Idea: ${title}`}
          onChange={(e) => setTitle(e.target.value.replace(/^idea:\s*/i, ""))}
        />
      );
    }

    render(<Harness />);
    const field = screen.getByLabelText("idea-title") as HTMLTextAreaElement;
    expect(field.value).toBe("Idea: Plan");

    await act(async () => {
      fireEvent.change(field, { target: { value: "Plan" } });
      await Promise.resolve();
    });
    expect(field.value).toBe("Idea: Plan");
  });

  it("preserves final IME composition text through onChange when onValueReconcile is omitted", async () => {
    function Harness() {
      const [val, setVal] = useState("");
      return <Input aria-label="settings-search" type="search" value={val} onChange={(e) => setVal(e.target.value)} />;
    }

    render(<Harness />);
    const input = screen.getByLabelText("settings-search") as HTMLInputElement;

    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "か" } });
    expect(input.value).toBe("か");

    // Final composition value differs from preedit with no trailing change event.
    await act(async () => {
      input.value = "漢";
      fireEvent.compositionEnd(input);
      await Promise.resolve();
    });
    expect(input.value).toBe("漢");
  });

  it("swaps forwarded refs A -> B on the same mounted node without breaking active composition", () => {
    const refA = { current: null as HTMLInputElement | null };
    const refB = { current: null as HTMLInputElement | null };
    const { rerender } = render(
      <Input aria-label="swap" value="abc" onChange={() => {}} ref={refA} />,
    );
    const node = screen.getByLabelText("swap") as HTMLInputElement;
    expect(refA.current).toBe(node);
    expect(refB.current).toBeNull();

    fireEvent.compositionStart(node);
    rerender(<Input aria-label="swap" value="abc" onChange={() => {}} ref={refB} />);
    expect(refA.current).toBeNull();
    expect(refB.current).toBe(node);
    // Active composition must remain intact so external prop does not overwrite it.
    node.value = "か";
    rerender(<Input aria-label="swap" value="xyz" onChange={() => {}} ref={refB} />);
    expect(node.value).toBe("か");
  });
});
