import { describe, expect, it } from "vitest";
import { parsePage } from "./parse";

const HEADER = "---\nplugins: [lens.nexus]\n---\n# Overview\n";
const TAG = "lens.plugins.nexus.agent-activity";
const OPEN = ":::" + TAG;
const BLOCK = OPEN + "\nversion: 1\nlimit: 20\nstate: working\nperiod: now\n:::";
const SOURCE = HEADER + BLOCK + "\nAfter";

describe("declarative plugin blocks", () => {
  it("maps a pinned block to a leaf node with 1-based inclusive source lines", () => {
    const { page, errors } = parsePage(SOURCE.replace(/\n/g, "\r\n"));
    expect(errors).toEqual([]);
    expect(page.nodes).toEqual([
      { type: "markdown", markdown: "# Overview", range: { startLine: 4, endLine: 4 } },
      {
        type: "component", tag: TAG, children: [], selfClosing: true,
        props: { version: "1", limit: "20", state: "working", period: "now" },
        range: { startLine: 5, endLine: 10 },
      },
      { type: "markdown", markdown: "After", range: { startLine: 11, endLine: 11 } },
    ]);
  });

  it("leaves declared handles for the registry and preserves only explicit fields", () => {
    const other = "lens.plugins.other-plugin.team-summary";
    const source = HEADER.replace("lens.nexus", "lens.other-plugin") + ":::" + other + "\nversion: 1\n:::";
    const { page, errors } = parsePage(source);
    expect(errors).toEqual([]);
    expect(page.nodes[1]).toMatchObject({ tag: other, props: { version: "1" }, selfClosing: true });
  });

  it.each(["all", "online", "working", "idle", "waiting"])("accepts state %s and limit 1", (state) => {
    expect(parsePage(SOURCE.replace("working", state).replace("20", "1")).errors).toEqual([]);
  });

  it.each([
    "version: 1", "limit: 0", "limit: 21", "limit: 02", "period: 24h", "state: offline",
    "state: [all]", "state: {value: online}", "  state: all", "state: ${x}", "project: other",
    "provider: nexus", "title: hello", "constructor: x", "__proto__: x", "<Decision id=\"D-1\" />",
  ])("keeps an invalid block inert and diagnoses the line for %s", (field) => {
    const body = OPEN + "\nversion: 1\n" + field + "\n:::\nStill here";
    const { errors, page } = parsePage(HEADER + body);
    expect(errors).toEqual([expect.objectContaining({
      code: "tag-invalid-props", range: { startLine: 7, endLine: 7 },
    })]);
    expect(page.nodes).toMatchObject([{ type: "markdown", markdown: "# Overview\n" + body }]);
  });

  it.each([
    SOURCE.replace("version: 1\n", ""), SOURCE.replace("lens.nexus", "Nexus"),
    SOURCE.replace("lens.nexus", "lens.other"), SOURCE.replace("agent-activity", "agent--activity"),
    SOURCE.replace("agent-activity", "agent.Activity"), SOURCE.replace("agent-activity", "agent_activity"),
    SOURCE.replace("plugins:", "allowed_components: [BottomLine]\nplugins:"),
  ])("requires an explicit provider, a valid name, permission and a pin", (source) => {
    const { errors, page } = parsePage(source);
    expect(errors[0].range.startLine).toBe(page.bodyStartLine + 1);
    expect(page.nodes.every((node) => node.type === "markdown")).toBe(true);
  });

  it("reports unsupported versions and the full source range for an unclosed block", () => {
    expect(parsePage(SOURCE.replace("version: 1", "version: 2")).errors[0].range.startLine).toBe(6);
    const { errors, page } = parsePage(HEADER + OPEN + "\nversion: 1\nlast");
    expect(errors[0]).toMatchObject({ code: "tag-unclosed", range: { startLine: 5, endLine: 7 } });
    expect(page.nodes[0]).toMatchObject({ markdown: expect.stringContaining("last") });
  });

  it("refuses nested blocks and continues with the next independent block", () => {
    const body = OPEN + "\nversion: 1\n" + BLOCK + "\n:::\n" + BLOCK;
    const { errors, page } = parsePage(HEADER + body);
    expect(errors[0].range.startLine).toBe(7);
    expect(page.nodes.filter((node) => node.type === "component")).toHaveLength(1);
    expect(page.nodes[1]).toMatchObject({ range: { startLine: 14, endLine: 19 } });
    expect(parsePage(HEADER + "<Timeline>\n" + BLOCK + "\n</Timeline>").errors).toHaveLength(1);
  });

  it("ignores inline text, indented code and examples inside longer fences", () => {
    const source = ["Example " + OPEN, "~~~~md", "~~~", BLOCK, "~~~~", BLOCK.replace(/^/gm, "    ")].join("\n");
    const { errors, page } = parsePage(source);
    expect(errors).toEqual([]);
    expect(page.nodes).toMatchObject([{ type: "markdown", markdown: source }]);
  });
});
