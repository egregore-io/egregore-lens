// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ProjectPageBody } from "../ProjectPageRenderer";
import { parsePage } from "../pageFormat/parse";
import { createPageComponentRegistry, PageComponentRegistryProvider } from "./registry";
import { registerDocumentExamples } from "./documentExamples";

const map = '<Nexus.IdentityMap example={"Timber"} sessions={["Session A","Session B"]} />';
const steps = '<NerveCenter.Steps items={\n [["Open a page","Find the author."],\n["Change sessions","Reopen the page."]]\n} />';
const ref = '<NerveCenter.Reference title={"T-1333 Design Delta"} section={"Plans"} />';
const header = "---\nexample: true\nplugins: [NerveCenter, Nexus]\n---\n";

afterEach(cleanup);
function draw(source: string, frontmatter = header, mode: "read" | "edit" = "read") {
  const registry = createPageComponentRegistry();
  registerDocumentExamples(registry);
  const { page } = parsePage(frontmatter + source + "\n\nAfter the component");
  const {container} = render(<PageComponentRegistryProvider registry={registry}>
    <ProjectPageBody page={page} nodes={page.nodes} projectId="p" pageSlug="sample" blocks={[]}
      pagePath="plans/sample.md" mode={mode} showComponents={false} renderMarkdown={text => <p>{text}</p>}/>
  </PageComponentRegistryProvider>);
  expect(container.textContent).toContain("After the component");
  return container;
}

it.each(["read","edit"] as const)("renders only static, accessible example data in %s mode", mode => {
  const root = draw([map, steps, ref].join("\n\n"), header, mode);
  expect(screen.getByRole("group").textContent).toBe("Session AClaudeTimberSession BCodex");
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByText("Open a page")).toBeTruthy();
  expect(screen.getByText("Plans · T-1333")).toBeTruthy();
  expect(screen.getByText("T-1333 Design Delta")).toBeTruthy();
  expect(root.querySelector("a,button,iframe")).toBeNull();
  expect(root.querySelectorAll('[data-state="ready"]')).toHaveLength(3);
  expect(root.querySelector('[data-start-line="5"]')).toBeTruthy();
});

it("requires the exact provider and explicit example flag", () => {
  const root = draw([map, steps, ref].join("\n"), header.replace("NerveCenter, Nexus", "nervecenter, nexus"));
  expect(root.querySelectorAll('[data-state="undeclared"]')).toHaveLength(3);
  for (const value of ["false", "yes", "[true]"]) {
    expect(draw(map, header.replace("true", value)).querySelector('[role="group"]')).toBeNull();
  }
});

it("keeps JSON-escaped values literal, even with braces and angle brackets", () => {
  const text = 'Read "this" } <img src=x>';
  const root = draw('  <NerveCenter.Reference section={"Notes"} title={' + JSON.stringify(text) + '} />  ');
  expect(root.querySelector("b")?.textContent).toBe(text);
  expect(root.querySelector("img")).toBeNull();
});

it("refuses attributes outside the strict JSON grammar", () => {
  for (const source of [
    map.replace('{"Timber"}', 'run()'), map.replace('{"Timber"}', '{run()}'),
    map.replace('{"Timber"}', '{"Timber" + "Other"}'), map.replace('{"Timber"}', '"Timber"'),
    map.replace('{"Timber"}', '{false}'), map.replace('/>', 'extra={"x"} />'),
    map.replace("sessions=", 'example={"Other"} sessions='), map.replace('/>', '></Nexus.IdentityMap>'),
    map + " text", map.replace('{"Timber"}', '{"' + "🌕".repeat(4100) + '"}'),
    '<NerveCenter.Steps items={["text",alert(1)]} />',
  ]) {
    const {errors, page} = parsePage(header + source);
    expect(errors.length).toBeGreaterThan(0);
    expect(page.nodes.some(node => node.type === "component")).toBe(false);
  }
  expect(parsePage(header + "Inline " + ref).page.nodes[0].type).toBe("markdown");
  expect(parsePage(header + "<BottomLine>\n" + ref + "\n</BottomLine>").errors.length).toBeGreaterThan(0);
});

it("contains malformed shapes, invalid scalar values and overlong content locally", () => {
  const items = (value: unknown) => '<NerveCenter.Steps items={' + JSON.stringify(value) + '} />';
  for (const source of [
    items([]), items([["Title"]]), items([["Title", "  "]]), items([["a", "b", "c"]]),
    items([["a".repeat(121), "b"]]), items([["a", "b".repeat(1025)]]), items(Array(33).fill(["a","b"])),
    map.replace("Timber", "x".repeat(81)), map.replace(',"Session B"', ""),
    map.replace('"Session B"', "null"), map.replace("Session B", "\\udfff"),
    ref.replace("Plans", "\\ud800"), ref.replace("Plans", "\\n"), ref.replace("Plans", "a".repeat(81)),
    ref.replace("T-1333", "x".repeat(241)),
  ]) {
    expect(draw(source).querySelector(".nerve-document-example-invalid")).toBeTruthy();
  }
  expect(draw(map.replace("Timber", "🌕".repeat(80))).querySelector('[role="group"]')).toBeTruthy();
});

it("preserves existing registrations and tears down its own definitions", () => {
  const registry = createPageComponentRegistry();
  const undo = registerDocumentExamples(registry);
  registerDocumentExamples(registry)();
  expect(registry.list()).toHaveLength(3);
  for (const entry of registry.list()) {
    expect(parsePage(header + entry.insertTemplate).errors).toEqual([]);
  }
  undo();
  expect(registry.list()).toEqual([]);
});
