import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WORKSPACE_FILE_EDIT_REFUSALS } from "./tauriCommands";

// The public TS refusal union must name exactly the codes the Python door can return.
describe("workspace file edit refusal codes", () => {
  it("match the Python schema's WorkspaceFileEditRefusal literal", () => {
    const schema = readFileSync(
      path.resolve(__dirname, "../../../src-tauri/src-python/lens/schemas/workspace.py"),
      "utf8",
    );
    const literal = schema.match(/WorkspaceFileEditRefusal = Literal\[([\s\S]*?)\]/);
    expect(literal).not.toBeNull();
    const python = [...literal![1]!.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]).sort();
    expect([...WORKSPACE_FILE_EDIT_REFUSALS].sort()).toEqual(python);
  });
});
