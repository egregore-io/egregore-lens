// @vitest-environment jsdom
// T-1773: Save as new version writes <stem>-edit-N.html and its edits.json beside the reviewed file,
// never the reviewed file; Send builds one message with full paths, plain words, selectors and keys.
import { describe, expect, it, vi } from "vitest";
import { addChange, emptyDraft, styleChange, textChange, type ElementInfo } from "./elementEditModel";
import { buildEditsJson, buildSendMessage, buildsInScript, editFileName, editSendKey, saveEditVersion } from "./elementEditSave";

const el = (over: Partial<ElementInfo>): ElementInfo => ({
  selector: "main#app > h2:nth-of-type(2)", key: "element:2.4", tag: "h2", name: "Services", quote: "Services",
  size: [100, 20], rect: [0, 0, 0.1, 0.1], crumbs: [], parent: null, firstChild: null, text: "Services", icons: 0, children: [], childCount: 0,
  // lens-style-allow: a mock-up page's own colours (test data)
  fontSize: 14, width: { mode: "auto", px: 100 }, height: { mode: "auto", px: 20 }, color: { value: "#ffffff", token: null },
  fill: { value: "transparent", token: null }, padding: [0, 0, 0, 0], margin: [0, 0, 0, 0], gap: null, group: false, index: 0, siblings: 1,
  parentName: "Main", palette: { fills: [], texts: [], sizes: [] }, ...over,
});
const root = "/p/mockups/t1754-integrations-mockups";
const source = `${root}/integrations-v2.html`;
const draft = addChange(
  addChange(emptyDraft, textChange(el({}), "Connected services", { viewport: "desktop 1360" })),
  styleChange(el({ selector: "div.actions", tag: "div", name: "Buttons", text: null, group: true, children: ["Sync now", "Configure"], gap: 8, key: "element:2.5.0.2" }),
    "gap", { gap: "12px" }, { gap: "8px" }, { before: "8", after: "12 px" },
    { viewport: "desktop 1360", note: { number: 2, text: "Sync now and Configure are too close together.", threadId: "t2" } }, "spacing"),
);

describe("the saved file's name", () => {
  it("is <stem>-edit-N.html, N past the folder's highest, from a version or an edit of it", () => {
    expect(editFileName("integrations-v2.html", ["integrations-v2.html"]).name).toBe("integrations-v2-edit-1.html");
    expect(editFileName("integrations-v2.html", ["integrations-v2-edit-1.html", "integrations-v2-edit-3.html.edits.json"])).toEqual({ name: "integrations-v2-edit-4.html", number: 4 });
    expect(editFileName("integrations-v2-edit-1.html", ["integrations-v2-edit-1.html"]).name).toBe("integrations-v2-edit-2.html");
    expect(buildsInScript("<p>static</p><script type=\"application/json\">{}</script>")).toBe(false);
    expect(buildsInScript("<main id=app></main><script>render()</script>")).toBe(true);
  });
});

describe("Save as new version", () => {
  it("writes the new page and edits.json beside it through the new-file door, and never the reviewed file", async () => {
    const original = "<!doctype html><html><body><main id=\"app\"></main><script>render()</script></body></html>";
    const writes: { sourcePath: string; copyPath?: string | null; text: string; visitId: string | null }[] = [];
    const workspace = {
      readFile: vi.fn(async (path: string, _cwd?: string | null, _max?: number | null, visitId?: string | null) => {
        expect(visitId).toMatch(/^mockup-edit-/);
        return { path, contents: original, truncated: false, binary: false, content_hash: "78b172b4" };
      }),
      readTree: vi.fn(async () => ({ root: { children: [{ name: "integrations-v2.html" }, { name: "integrations-v1.html" }] } })),
      saveBinaryFileCopy: vi.fn(async (input: { sourcePath: string; copyPath?: string | null; bytes: Uint8Array; visitId: string | null }) => {
        writes.push({ sourcePath: input.sourcePath, copyPath: input.copyPath, text: new TextDecoder().decode(input.bytes), visitId: input.visitId });
        return { path: input.copyPath!, status: "saved", message: null };
      }),
    };
    const saved = await saveEditVersion({ workspace, sourcePath: source, draft, savedBy: "Operator", owner: "Maintainer" });
    expect(saved).toMatchObject({ savedPath: `${root}/integrations-v2-edit-1.html`, editsPath: `${root}/integrations-v2-edit-1.html.edits.json`, number: 1, count: 2, scripted: true });
    expect(writes.map((w) => w.copyPath)).toEqual([`${root}/integrations-v2-edit-1.html`, `${root}/integrations-v2-edit-1.html.edits.json`]);
    // Every write is a new file; the reviewed file is only ever the source the copy is made beside.
    expect(writes.every((w) => w.copyPath !== source && w.sourcePath === source)).toBe(true);
    expect(writes[0]!.visitId).toBe(workspace.readFile.mock.calls[0]![3]);
    expect(writes[0]!.text.startsWith(original.slice(0, original.indexOf("</body>")))).toBe(true);
    expect(writes[0]!.text).toContain('<script data-lens-edits="lens.mockup-edits.v1">');
    const edits = JSON.parse(writes[1]!.text);
    expect(edits.instructions).toEqual([
      "1. Change the text of the “Services” heading from “Services” to “Connected services”.",
      "2. Change the space between Sync now and Configure from 8 to 12 px.",
    ]);
    expect(edits.operations).toEqual([
      { n: 1, kind: "text", selector: "main#app > h2:nth-of-type(2)", key: "element:2.4", quote: "Services", before: "Services", after: "Connected services",
        instruction: edits.instructions[0].slice(3), viewport: "desktop 1360" },
      { n: 2, kind: "style", selector: "div.actions", key: "element:2.5.0.2", quote: "Services", before: { gap: "8px" }, after: { gap: "12px" },
        instruction: edits.instructions[1].slice(3), viewport: "desktop 1360", note: { number: 2, text: "Sync now and Configure are too close together." } },
    ]);
    expect(edits).toMatchObject({ schema: "lens.mockup-edits.v1", source: "integrations-v2.html", source_hash: "78b172b4", saved_as: "integrations-v2-edit-1.html", saved_by: "Operator", owner: "Maintainer", replay: "script" });
  });

  it("stops before writing when the page cannot be read whole", async () => {
    const save = vi.fn();
    await expect(saveEditVersion({
      workspace: { readFile: async () => ({ path: source, contents: "x", truncated: true, binary: false }), readTree: async () => ({ root: {} }), saveBinaryFileCopy: save },
      sourcePath: source, draft, savedBy: "Operator", owner: null,
    })).rejects.toThrow(/too large/);
    expect(save).not.toHaveBeenCalled();
  });
});

describe("Send to the owner", () => {
  it("one message: full paths, the steps in plain words, each selector and review key, the view, and Operator's line", () => {
    const saved = { sourcePath: source, savedPath: `${root}/integrations-v2-edit-1.html`, editsPath: `${root}/integrations-v2-edit-1.html.edits.json`, number: 1, count: 2, scripted: true };
    const text = buildSendMessage({ by: "Operator", title: "integrations-v2.html", saved, ops: draft.ops, extra: "Keep the gap on the phone layout too." });
    expect(text).toContain("Operator edited integrations-v2.html and saved it as a new version (2 changes).");
    expect(text).toContain("The page builds its markup in its script, so change it there");
    expect(text).toContain(`Reviewed file, unchanged: ${source}`);
    expect(text).toContain(`Edited copy: ${root}/integrations-v2-edit-1.html`);
    expect(text).toContain(`Change set: ${root}/integrations-v2-edit-1.html.edits.json`);
    expect(text).toContain("1. “Services” heading: change the text from “Services” to “Connected services”.");
    expect(text).toContain("2. Sync now and Configure: change the space between them from 8 to 12 px. This answers note #2");
    expect(text).toContain("   main#app > h2:nth-of-type(2) · key element:2.4");
    expect(text).toContain('This answers note #2: "Sync now and Configure are too close together."');
    expect(text).toContain("   div.actions · key element:2.5.0.2");
    expect(text).toContain("Made in the desktop view (1360 px). The page uses one file for both views.");
    expect(text).toContain('Operator adds: "Keep the gap on the phone layout too."');
    expect(buildEditsJson({ sourcePath: source, savedPath: saved.savedPath, sourceHash: "", savedBy: "Operator", owner: null, scripted: false, ops: [] }).replay).toBe("load");
  });
});

it("the send's key is one Nexus accepts", () => {
  const key = editSendKey(`${root}/integrations v2 (copy)-edit-1.html`, 1_700_000_000_000);
  expect(key).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  expect(key.startsWith("lens-mockup-edit:integrations-v2-")).toBe(true);
  expect(editSendKey(`${root}/${"x".repeat(400)}.html`).length).toBeLessThanOrEqual(128);
});
