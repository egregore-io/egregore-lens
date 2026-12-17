// @vitest-environment jsdom
// T-1773: the change set (undo, redo, revert one, discard), its plain words, and the operation
// each inspector field makes.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addChange,
  arrangeChange,
  changeMarks,
  emptyDraft,
  engineOps,
  readDraft,
  redo,
  revert,
  sanitizeInspect,
  styleChange,
  textChange,
  undo,
  writeDraft,
  clearDrafts,
  type EditDraft,
  type EditOp,
  type ElementInfo,
} from "./elementEditModel";
import { InspectorSections } from "./EditInspector";

const info = (over: Partial<ElementInfo> = {}): ElementInfo => ({
  selector: "main#app > h2:nth-of-type(2)", key: "element:2.4", tag: "h2", name: "Services", quote: "Services",
  size: [118, 40], rect: [0.1, 0.2, 0.1, 0.03], crumbs: [{ name: "Page", selector: "body" }, { name: "Services", selector: "main#app > h2:nth-of-type(2)" }],
  parent: "main#app", firstChild: null, text: "Services", icons: 0, children: [], childCount: 0, fontSize: 14,
  width: { mode: "auto", px: 118 }, height: { mode: "auto", px: 40 },
  // lens-style-allow: a mock-up page's own colours (test data)
  color: { value: "#ffffff", token: "--lens-text-primary" }, fill: { value: "#121212", token: "--lens-bg-tertiary" },
  padding: [9, 13, 9, 13], margin: [0, 0, 0, 0], gap: null, group: false, index: 1, siblings: 3, parentName: "Main",
  palette: {
    // lens-style-allow: a mock-up page's own colours (test data)
    fills: [{ name: "--lens-bg-tertiary", value: "#121212", token: "--lens-bg-tertiary" }, { name: "--jira-primary", value: "#2c2c2c", token: "--jira-primary" }],
    // lens-style-allow: a mock-up page's own colours (test data)
    texts: [{ name: "--lens-text-primary", value: "#ffffff", token: "--lens-text-primary" }],
    sizes: [12, 14, 15, 16, 20],
  },
  ...over,
});
const ctx = { viewport: "desktop 1360" };

afterEach(() => {
  cleanup();
  clearDrafts();
});

describe("the change set", () => {
  it("typing merges into one text change; stepping one value merges too", () => {
    let d: EditDraft = emptyDraft;
    d = addChange(d, textChange(info(), "Connected", ctx));
    d = addChange(d, textChange(info(), "Connected services", ctx));
    expect(d.ops).toHaveLength(1);
    expect(d.ops[0]).toMatchObject({ kind: "text", before: "Services", after: "Connected services",
      what: "“Services” heading", how: "Text changed to “Connected services”" });
    const group = info({ selector: "div.actions", tag: "div", name: "Buttons", text: null, group: true, children: ["Sync now", "Configure"], gap: 8 });
    d = addChange(d, styleChange(group, "gap", { gap: "12px" }, { gap: "8px" }, { before: "8", after: "12 px" }, ctx, "spacing"));
    d = addChange(d, styleChange({ ...group, gap: 12 }, "gap", { gap: "16px" }, { gap: "12px" }, { before: "12", after: "16 px" }, ctx, "spacing"));
    expect(d.ops).toHaveLength(2);
    expect(d.ops[1]).toMatchObject({ before: { gap: "8px" }, after: { gap: "16px" }, what: "Sync now and Configure", how: "Space between 8 → 16 px" });
  });

  it("undo keeps the change listed (crossed out) for redo; a new change drops it; revert takes one out; discard empties", () => {
    const a = textChange(info(), "A", ctx);
    const b = arrangeChange(info({ selector: "div.later", tag: "div", name: "Coming later", text: null }), "remove", ctx);
    let d = addChange(addChange(emptyDraft, a), b);
    d = undo(d);
    expect(d.ops.map((o) => o.id)).toEqual([a.id]);
    expect(d.undone.map((o) => o.id)).toEqual([b.id]);
    d = redo(d);
    expect(d.ops.map((o) => o.id)).toEqual([a.id, b.id]);
    expect(d.undone).toEqual([]);
    d = undo(d);
    d = addChange(d, arrangeChange(info(), "duplicate", ctx));
    expect(d.undone).toEqual([]);
    d = revert(d, a.id);
    expect(d.ops.map((o) => o.kind)).toEqual(["duplicate"]);
    expect(engineOps(d)).toEqual([{ id: d.ops[0]!.id, kind: "duplicate", selector: info().selector }]);
    expect(changeMarks(addChange(d, b))).toEqual([{ n: 1, selector: info().selector }]);
  });

  it("a board's draft survives the view unmounting (this session)", () => {
    const d = addChange(emptyDraft, textChange(info(), "Kept", ctx));
    writeDraft("/m/page-v2.html", d);
    expect(readDraft("/m/page-v2.html").ops[0]!.after).toBe("Kept");
    writeDraft("/m/page-v2.html", emptyDraft);
    expect(readDraft("/m/page-v2.html")).toBe(emptyDraft);
  });

  it("bounds what a page reports about an element", () => {
    expect(sanitizeInspect({ selector: "p", tag: "p", name: "x", rect: [0, 0, 2, 1] })).toBeUndefined();
    const clean = sanitizeInspect({ ...info(), color: { value: "red; background:url(x)", token: null }, extra: "drop me" });
    expect(clean?.color).toEqual({ value: "transparent", token: null });
    expect((clean as unknown as Record<string, unknown>).extra).toBeUndefined();
  });
});

describe("each inspector field makes its operation", () => {
  const setup = (over: Partial<ElementInfo> = {}) => {
    const changes: EditOp[] = [];
    // lens-style-allow: a mock-up page's own colours (test data)
    render(<InspectorSections info={info(over)} draft={emptyDraft} ctx={ctx} lens={[{ name: "--lens-good", value: "#22c55e", token: "--lens-good" }]}
      onChange={(op) => changes.push(op)} onRevertSection={vi.fn()} onSelect={vi.fn()} />);
    return changes;
  };

  it("Text", () => {
    const ops = setup();
    fireEvent.change(screen.getByRole("textbox", { name: "Text" }), { target: { value: "Connected services" } });
    expect(ops[0]).toMatchObject({ kind: "text", text: "Connected services", section: "text", viewport: "desktop 1360" });
  });

  it("Size: font size from the page's sizes; width Fill and Fixed; height Fixed", () => {
    const ops = setup();
    fireEvent.click(screen.getByRole("button", { name: "More font size" }));
    expect(ops.at(-1)).toMatchObject({ kind: "style", set: { "font-size": "15px" }, how: "Font size 14 → 15 px" });
    fireEvent.click(within(screen.getByRole("region", { name: "Size" })).getByRole("button", { name: "20" }));
    expect(ops.at(-1)!.set).toEqual({ "font-size": "20px" });
    fireEvent.click(within(screen.getByRole("group", { name: "Width" })).getByRole("button", { name: "Fill" }));
    expect(ops.at(-1)!.set).toEqual({ width: "100%" });
    fireEvent.click(within(screen.getByRole("group", { name: "Width" })).getByRole("button", { name: "Fixed" }));
    expect(ops.at(-1)!.set).toEqual({ width: "118px" });
    fireEvent.click(within(screen.getByRole("group", { name: "Height" })).getByRole("button", { name: "Fixed" }));
    expect(ops.at(-1)!.set).toEqual({ height: "40px" });
  });

  it("Colour: only the page's own colours and Lens tokens, never a free hex", () => {
    const ops = setup();
    expect(screen.queryByRole("textbox", { name: /hex|colour/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Jira primary" }));
    expect(ops.at(-1)).toMatchObject({ set: { "background-color": "var(--jira-primary)" }, how: "Fill Lens bg tertiary → Jira primary" });
    fireEvent.click(screen.getByRole("button", { name: "Good" }));
    // lens-style-allow: a mock-up page's own colours (test data)
    expect(ops.at(-1)!.set).toEqual({ color: "var(--lens-good, #22c55e)" });
  });

  it("Spacing: padding and margin on 0–32 steps; Gap for groups", () => {
    const ops = setup({ text: null, group: true, gap: 8, children: ["Sync now", "Configure"] });
    fireEvent.click(screen.getByRole("button", { name: "More padding" }));
    expect(ops.at(-1)!.set).toEqual({ "padding-top": "16px", "padding-right": "16px", "padding-bottom": "16px", "padding-left": "16px" });
    fireEvent.click(screen.getByRole("button", { name: "More margin" }));
    expect(ops.at(-1)!.set).toEqual({ "margin-top": "4px", "margin-right": "4px", "margin-bottom": "4px", "margin-left": "4px" });
    fireEvent.click(screen.getByRole("button", { name: "More space between items" }));
    expect(ops.at(-1)).toMatchObject({ set: { gap: "12px" }, how: "Space between 8 → 12 px", what: "Sync now and Configure" });
    fireEvent.click(screen.getByRole("button", { name: "Space between 32 px" }));
    expect(ops.at(-1)!.set).toEqual({ gap: "32px" });
  });

  it("Arrange: move up and down, duplicate, remove", () => {
    const ops = setup();
    fireEvent.click(screen.getByRole("button", { name: "Move up" }));
    fireEvent.click(screen.getByRole("button", { name: "Move down" }));
    fireEvent.click(screen.getByRole("button", { name: "Duplicate" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(ops.map((o) => [o.kind, o.dir ?? null])).toEqual([["move", -1], ["move", 1], ["duplicate", null], ["remove", null]]);
    expect(ops[3]!.instruction).toBe("Remove the “Services” heading.");
  });
});
