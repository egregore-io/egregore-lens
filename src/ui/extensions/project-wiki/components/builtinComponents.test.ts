import { expect, it } from "vitest";
import { parsePage } from "../pageFormat/parse";
import { createPageComponentRegistry } from "../pageComponents/registry";
import { BUILTIN_PAGE_COMPONENTS, registerPageComponents } from "./builtinComponents";

it("gates board records by declaration, keeps evidence blocks available, and provides parseable templates", () => {
  const registry = createPageComponentRegistry();
  const undo = registerPageComponents(registry);
  expect(registry.list([]).map(entry => entry.tag).sort()).toEqual(["CodeTrace", "Diff", "Flowchart", "Timeline"]);
  expect(registry.list(["action-board"]).map(entry => entry.tag)).toEqual(expect.arrayContaining(["Ticket","Decision"]));
  registerPageComponents(registry);
  expect(registry.list()).toHaveLength(BUILTIN_PAGE_COMPONENTS.length);
  for (const def of registry.list()) {
    const { page, errors } = parsePage(def.insertTemplate!);
    expect(errors).toEqual([]);
    expect(page.nodes[0]).toMatchObject({ type: "component", tag: def.tag });
  }
  undo();
  expect(registry.list()).toHaveLength(0);
});
