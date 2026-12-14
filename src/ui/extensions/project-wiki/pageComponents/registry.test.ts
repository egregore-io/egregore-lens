import { describe, expect, it } from "vitest";
import {
  PAGE_CORE_PROVIDER,
  createPageComponentRegistry,
  getPageComponent,
  listPageComponents,
  pageComponentAllowed,
  pageComponentId,
  pageComponentInsertSource,
  pagePluginLabel,
  pagePropsJsonSchema,
  registerPageComponent,
  type PageComponentDefinition,
} from "./registry";

const Render = () => null;

function definition(tag: string, provider: string, group: string, label = tag): PageComponentDefinition {
  return { tag, provider, group, label, props: [], render: Render };
}

describe("page component registry", () => {
  it("starts empty", () => {
    expect(listPageComponents()).toEqual([]);
    expect(getPageComponent("TicketClose")).toBeUndefined();
  });

  it("registers, looks up by tag and unregisters", () => {
    const ticketClose = definition("TicketClose", "action-board", "Action Board");
    const unregister = registerPageComponent(ticketClose);
    expect(getPageComponent("TicketClose")).toBe(ticketClose);
    expect(listPageComponents()).toEqual([ticketClose]);
    unregister();
    expect(getPageComponent("TicketClose")).toBeUndefined();
    expect(listPageComponents()).toEqual([]);
  });

  it("refuses a second component with the same tag", () => {
    const registry = createPageComponentRegistry();
    registry.register(definition("Decision", "action-board", "Action Board"));
    expect(() => registry.register(definition("Decision", "nexus", "Nexus"))).toThrow(/already registered/);
  });

  it("refuses an empty tag", () => {
    const registry = createPageComponentRegistry();
    expect(() => registry.register(definition("  ", "nexus", "Nexus"))).toThrow(/needs a tag/);
  });

  it("filters by a page's plugins, always keeping core, sorted by group then label", () => {
    const registry = createPageComponentRegistry();
    const bottomLine = definition("BottomLine", PAGE_CORE_PROVIDER, "Lens core", "Bottom line");
    const ticketList = definition("TicketList", "action-board", "Action Board", "Ticket list");
    const decision = definition("Decision", "action-board", "Action Board", "Decision");
    const activity = definition("AgentActivity", "nexus", "Nexus", "Agent activity");
    const usage = definition("UsageMeter", "cli-proxy", "CLI Manager", "Usage");
    for (const entry of [bottomLine, ticketList, decision, activity, usage]) registry.register(entry);

    expect(registry.list(["action-board"]).map((entry) => entry.tag)).toEqual(["Decision", "TicketList", "BottomLine"]);
    expect(registry.list([]).map((entry) => entry.tag)).toEqual(["BottomLine"]);
    expect(registry.list().map((entry) => entry.tag)).toEqual([
      "Decision",
      "TicketList",
      "UsageMeter",
      "BottomLine",
      "AgentActivity",
    ]);
  });
});

describe("page component helpers", () => {
  it("allows core always and other providers only when the page declares them", () => {
    expect(pageComponentAllowed({ provider: PAGE_CORE_PROVIDER }, [])).toBe(true);
    expect(pageComponentAllowed({ provider: "nexus" }, ["action-board"])).toBe(false);
    expect(pageComponentAllowed({ provider: "nexus" }, ["nexus"])).toBe(true);
  });

  it("names plugins, ids and insert source", () => {
    expect(pagePluginLabel("cli-proxy")).toBe("CLI Manager");
    expect(pagePluginLabel("my-plugin")).toBe("my-plugin");
    expect(pageComponentId({ provider: "action-board", tag: "TicketClose" })).toBe("action-board.TicketClose");
    expect(pageComponentId({ id: "action-board.ticket-close", provider: "action-board", tag: "TicketClose" })).toBe("action-board.ticket-close");
    expect(pageComponentInsertSource({ tag: "Decision" })).toBe("<Decision />");
    expect(pageComponentInsertSource({ tag: "Decision", insertTemplate: "<Decision id=\"\" />" })).toBe("<Decision id=\"\" />");
  });

  it("turns prop descriptors into a closed JSON Schema (the future manifest propsSchema)", () => {
    const schema = pagePropsJsonSchema([
      { name: "id", type: "ticket-ref", required: true, label: "Ticket" },
      { name: "allowNote", type: "boolean" },
      { name: "tone", type: "enum", values: ["info", "warn"] },
    ]);
    expect(schema).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        id: { type: "string", title: "Ticket", pattern: "^[A-Z][A-Z0-9]*-\\d+$" },
        allowNote: { type: "string", enum: ["true", "false"] },
        tone: { type: "string", enum: ["info", "warn"] },
      },
      required: ["id"],
      additionalProperties: false,
    });
    expect(new RegExp((schema.properties as Record<string, { pattern: string }>).id.pattern).test("T-603")).toBe(true);
  });
});
