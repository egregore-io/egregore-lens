// @vitest-environment jsdom
// the engine that previews changes in a mock-up's page and replays a saved change set.
import { afterEach, describe, expect, it } from "vitest";
import { mockupEditEngine } from "../../../../../electron/mockupEditEngine.cjs";
import { mockupMarks } from "../../../../../electron/mockupMarks.cjs";
import engineSource from "../../../../../electron/mockupEditEngine.cjs?raw";
import { buildSavedHtml } from "./elementEditSave";
import { engineOps, type EditOp } from "./elementEditModel";

const PAGE = `<main id="app"><h2>Built in</h2><section class="box"><p>Projects</p></section><h2>Services</h2>
<section class="box"><div class="row service"><div class="info"><h3>Jira</h3></div><div class="actions"><button type="button"><svg aria-hidden="true"></svg>Sync now</button><button type="button">Configure</button></div></div><div class="later"><small>Coming later</small></div></section></main>`;

// jsdom runs the saved page's own scripts here (no @types/jsdom in this repo).
const jsdomModule = "jsdom";
type Dom = { window: Window & typeof globalThis & { close(): void } };
const JSDOM = async (html: string): Promise<Dom> => {
  const { JSDOM: Ctor } = await import(/* @vite-ignore */ jsdomModule);
  return new Ctor(html, { runScripts: "dangerously" }) as Dom;
};

afterEach(() => {
  document.body.innerHTML = "";
});

describe("the edit engine (electron/mockupEditEngine.cjs)", () => {
  it("names an element, finds it again by selector and by review key", () => {
    document.body.innerHTML = PAGE;
    const engine = mockupEditEngine(document);
    const sync = document.querySelector(".actions button")!;
    const selector = engine.selectorFor(sync);
    expect(selector).toBe("main#app > section.box:nth-of-type(2) > div.row.service:nth-of-type(1) > div.actions:nth-of-type(2) > button:nth-of-type(1)");
    expect(engine.find(selector)).toBe(sync);
    expect(engine.byKey(engine.keyOf(sync))).toBe(sync);
    expect(engine.nameOf(sync)).toBe("Sync now");
    const info = engine.inspect(sync);
    expect(info).toMatchObject({ tag: "button", name: "Sync now", text: "Sync now", icons: 1, parent: engine.selectorFor(sync.parentElement), index: 0, siblings: 2 });
    expect(info.crumbs.map((c: { name: string }) => c.name)[0]).toBe("Page");
    const group = engine.inspect(sync.parentElement);
    expect(group.text).toBeNull();
    expect(group.children).toEqual(["Sync now", "Configure"]);
  });

  it("tells elements of one kind right under <body> apart, with and without ids, to edit, save and note", async () => {
    const page = '<p>One</p><p id="two">Two</p><p>Three</p><p id="same">Four</p><p id="same">Five</p><div class="card">Six</div><div class="card">Seven</div>';
    document.body.innerHTML = page;
    const engine = mockupEditEngine(document);
    const all = [...document.body.children];
    const selectors = all.map((el) => engine.selectorFor(el));
    expect(selectors[1]).toBe("#two");
    expect(selectors[2]).toBe("body > p:nth-of-type(3)");
    expect(selectors.map((s) => engine.find(s))).toEqual(all);
    // A comment's address is a path of places and was right all along.
    expect(all.map((el) => mockupMarks(document).measure([{ key: engine.keyOf(el), quote: el.textContent! }])[0]!.el)).toEqual(all);
    const ops = selectors.map((selector, i) => ({ id: String(i), kind: "text", selector, text: `New ${i}` }));
    const texts = (doc: Document) => [...doc.querySelectorAll("p, div")].map((el) => el.textContent);
    const edited = all.map((_, i) => `New ${i}`);
    expect(engine.reconcile(ops)).toEqual([]);
    expect(texts(document)).toEqual(edited);
    const saved = await JSDOM(buildSavedHtml(`<!doctype html><html><body>${page}</body></html>`, { ops: ops as unknown as EditOp[] }, { source: "a.html", editsFile: "a-edit-1.html.edits.json" }));
    await new Promise((resolve) => saved.window.setTimeout(resolve, 30));
    expect(texts(saved.window.document)).toEqual(edited);
    // Edits kept with the older, shorter address still go where they went.
    engine.reconcile([]);
    expect(engine.find("body > p")).toBe(document.querySelector("p"));
    expect(engine.reconcile([{ id: "old", kind: "text", selector: "body > div.card", text: "Old" }])).toEqual([]);
    expect(document.querySelector("div")!.textContent).toBe("Old");
  });

  it("says what is marked, also when a picture or a drawn area has no words of its own", () => {
    document.body.innerHTML = '<main><button title="Victor: Quiet"><span><svg></svg></span></button><div class="map"><canvas></canvas><p>This computer,  14 agents</p></div><i></i></main>';
    const { quoteOf } = mockupMarks(document);
    const of = (selector: string) => quoteOf(document.querySelector(selector)!);
    expect([of("p"), of("svg"), of("canvas")]).toEqual(["This computer, 14 agents", "Victor: Quiet", "This computer, 14 agents"]);
    document.body.innerHTML = "<i></i>";
    expect(of("i")).toBe("");
  });

  it("applies text, style, duplicate, move and remove, and undoes each exactly", () => {
    document.body.innerHTML = PAGE;
    const engine = mockupEditEngine(document);
    const before = document.body.innerHTML;
    const sync = engine.selectorFor(document.querySelector(".actions button")!);
    const heading = engine.selectorFor(document.querySelectorAll("h2")[1]!);
    const undo = [
      engine.apply({ kind: "text", selector: sync, text: "Sync all" }),
      engine.apply({ kind: "style", selector: heading, set: { "font-size": "20px", color: "var(--jira-primary)" } }),
      engine.apply({ kind: "duplicate", selector: engine.selectorFor(document.querySelector(".later")!) }),
      engine.apply({ kind: "move", selector: engine.selectorFor(document.querySelectorAll(".actions button")[1]!), dir: -1 }),
      engine.apply({ kind: "remove", selector: engine.selectorFor(document.querySelector(".info")!) }),
    ];
    // The icon beside the text stays.
    const button = [...document.querySelectorAll(".actions button")].find((b) => b.textContent?.includes("Sync all"))!;
    expect(button.querySelector("svg")).toBeTruthy();
    expect(document.querySelectorAll("h2")[1]!.getAttribute("style")).toContain("font-size: 20px");
    expect(document.querySelectorAll(".later")).toHaveLength(2);
    expect(document.querySelector(".actions button")!.textContent).toBe("Configure");
    expect(document.querySelector(".info")).toBeNull();
    for (const u of undo.reverse()) u!();
    expect(document.body.innerHTML).toBe(before);
  });

  it("refuses a value that is not a length, a colour or a var() (no url, no script)", () => {
    const engine = mockupEditEngine(document);
    expect(engine.validOp({ kind: "style", selector: "p", set: { color: "url(javascript:alert(1))" } })).toBe(false);
    expect(engine.validOp({ kind: "style", selector: "p", set: { "background-image": "none" } })).toBe(false);
    expect(engine.validOp({ kind: "style", selector: "p", set: { gap: "12px" } })).toBe(true);
    // lens-style-allow: a mock-up page's own colours (test data)
    expect(engine.validOp({ kind: "style", selector: "p", set: { color: "var(--lens-good, #22c55e)" } })).toBe(true);
  });

  it("reconciles: keeps the applied prefix, undoes what was dropped, applies the new tail", () => {
    document.body.innerHTML = PAGE;
    const engine = mockupEditEngine(document);
    const pristine = document.body.innerHTML;
    const heading = engine.selectorFor(document.querySelectorAll("h2")[1]!);
    const later = engine.selectorFor(document.querySelector(".later")!);
    const a = { id: "a", kind: "text", selector: heading, text: "Connected services" };
    const b = { id: "b", kind: "remove", selector: later };
    const c = { id: "c", kind: "style", selector: "#nope", set: { gap: "4px" } };
    expect(engine.reconcile([a, b, c])).toEqual(["c"]);
    expect(document.querySelectorAll("h2")[1]!.textContent).toBe("Connected services");
    expect(document.querySelector(".later")).toBeNull();
    // Undo b (revert one in the middle works the same way).
    engine.reconcile([a]);
    expect(document.querySelector(".later")).toBeTruthy();
    engine.reconcile([]);
    expect(document.body.innerHTML).toBe(pristine);
  });

  it("the saved file keeps the page's script and replays the changes after it draws, and after a re-render", async () => {
    const original = `<!doctype html><html><head><title>Integrations · v2</title></head><body>
<main id="app"></main>
<footer><select id="demo"><option value="healthy">Connected</option><option value="empty">Nothing connected</option></select></footer>
<script>
function render(state) {
  document.getElementById("app").innerHTML = '<h2>Built in</h2><section class="box"><p>Projects</p></section><h2>Services</h2>' +
    '<section class="box"><div class="actions"><button type="button">Sync now</button><button type="button">Configure</button></div>' +
    (state === "empty" ? '' : '<div class="later"><small>Coming later</small></div>') + '</section>';
}
render("healthy");
document.getElementById("demo").addEventListener("change", (e) => render(e.target.value));
</script>
</body></html>`;
    // Selectors as the live preview computed them (the page drawn by its script).
    const probe = await JSDOM(original);
    const live = mockupEditEngine(probe.window.document);
    const doc = probe.window.document;
    const ops: EditOp[] = [
      { id: "1", kind: "text", selector: live.selectorFor(doc.querySelectorAll("h2")[1]!), text: "Connected services" },
      { id: "2", kind: "style", selector: live.selectorFor(doc.querySelector(".actions")!), set: { gap: "12px" } },
      { id: "3", kind: "duplicate", selector: live.selectorFor(doc.querySelector(".actions button")!) },
    ].map((op) => ({ ...op, key: null, quote: "", section: "text", before: null, after: null, what: "", how: "", instruction: "", viewport: "desktop 1360" }) as EditOp);
    probe.window.close();
    const saved = buildSavedHtml(original, { ops }, { source: "integrations-v2.html", editsFile: "integrations-v2-edit-1.html.edits.json" });
    // The page's own script stays, untouched, ahead of the replay.
    expect(saved).toContain('document.getElementById("demo").addEventListener');
    expect(saved.indexOf("render(\"healthy\")")).toBeLessThan(saved.indexOf("data-lens-edits"));
    expect(saved).toContain(JSON.stringify(engineOps({ ops, undone: [] })).replace(/</g, "\\u003c"));
    const page = await JSDOM(saved);
    const wait = () => new Promise((resolve) => page.window.setTimeout(resolve, 30));
    await wait();
    const d = page.window.document;
    expect(d.querySelectorAll("h2")[1]!.textContent).toBe("Connected services");
    expect((d.querySelector(".actions") as HTMLElement).style.gap).toBe("12px");
    expect(d.querySelectorAll(".actions button")).toHaveLength(3);
    // "View state" re-renders the page: the changes follow, once each.
    const select = d.getElementById("demo") as HTMLSelectElement;
    select.value = "empty";
    select.dispatchEvent(new page.window.Event("change"));
    await wait();
    expect(d.querySelectorAll("h2")[1]!.textContent).toBe("Connected services");
    expect(d.querySelectorAll(".actions button")).toHaveLength(3);
    expect(d.querySelector(".later")).toBeNull();
    await wait();
    expect(d.querySelectorAll(".actions button")).toHaveLength(3);
    page.window.close();
  });

  it("is safe to embed: its source never closes a script element", () => {
    expect(/<\/script/i.test(engineSource)).toBe(false);
    expect(/<!--/.test(engineSource)).toBe(false);
  });
});
