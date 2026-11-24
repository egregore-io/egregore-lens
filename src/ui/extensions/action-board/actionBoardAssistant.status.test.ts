// The assistant may set only a column its item's board has (C37 "Columns"):
// an explicit unknown status is reported, never quietly turned into the
// start column; a missing status starts in the start column.
import { beforeEach, describe, expect, it } from "vitest";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { parseAssistantJsonActions } from "./actionBoardAssistant";

const projects = [{ id: "p1", name: "Lane" }] as never;

function reply(actions: unknown[]) {
  return `Done.\n\n\`\`\`json\n${JSON.stringify({ actions })}\n\`\`\``;
}

beforeEach(() => {
  __actionColumnsTest.reset();
  const base = builtInColumns("p1");
  __actionColumnsTest.publish({
    ...base,
    columns: [...base.columns, { id: "col_qa", project_scope: "p1", name: "QA", kind: "review", colour: "", position: 7 }],
    fallback_id: "backlog",
  });
});

describe("assistant statuses", () => {
  it("keeps a column the board has; a missing status stays absent (the store applies the project's start column)", () => {
    const [qa, missing] = parseAssistantJsonActions(reply([
      { title: "Check it", egregoreProjectId: "p1", status: "col_qa" },
      { title: "Later", egregoreProjectId: "p1" },
    ]), projects);
    expect(qa.status).toBe("col_qa");
    expect(missing.status).toBeUndefined();
  });

  it("an explicit status the board does not have is reported, not turned into the start column", () => {
    expect(() => parseAssistantJsonActions(reply([{ title: "Odd", egregoreProjectId: "p1", status: "shipping" }]), projects))
      .toThrow(/shipping/);
  });
});
