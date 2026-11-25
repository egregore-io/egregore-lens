import { describe, expect, it, vi } from "vitest";
import { createEditorDocument, documentInternals } from "./document";
import { validateTextCommands } from "./commands";

describe("editor commands (edit.*, md.*, search.*, declared textCommands)", () => {
  it("runs md.* headless on markdown documents and refuses on plain/code or read-only", () => {
    const mdDoc = createEditorDocument({ label: "doc.md", text: "hello", language: "markdown" });
    const internals = documentInternals(mdDoc);
    internals.dispatch({ selection: { anchor: 0, head: 5 } });

    expect(mdDoc.runCommand("md.bold")).toBe("ran");
    expect(mdDoc.text()).toBe("**hello**");

    expect(mdDoc.runCommand("md.heading.2")).toBe("ran");
    expect(mdDoc.text()).toBe("## **hello**");

    // Plain document returns not-applicable for md.*
    const plainDoc = createEditorDocument({ label: "plain.txt", text: "hello", language: "plain" });
    documentInternals(plainDoc).dispatch({ selection: { anchor: 0, head: 5 } });
    expect(plainDoc.runCommand("md.bold")).toBe("not-applicable");
    expect(plainDoc.text()).toBe("hello");

    // Read-only and mixed documents refuse formatting with no mutation
    const roDoc = createEditorDocument({ label: "ro.md", text: "hello", language: "markdown", readOnly: true });
    expect(roDoc.runCommand("md.bold")).toBe("not-applicable");

    // Unknown command returns unknown
    expect(mdDoc.runCommand("nope.command")).toBe("unknown");

    // search.* without mounted view returns not-applicable
    expect(mdDoc.runCommand("search.open")).toBe("not-applicable");

    mdDoc.dispose({ unsaved: "consumer-owns" });
    plainDoc.dispose({ unsaved: "consumer-owns" });
    roDoc.dispose({ unsaved: "consumer-owns" });

    // Every command returns disposed after disposal
    expect(mdDoc.runCommand("md.bold")).toBe("disposed");
    expect(mdDoc.runCommand("nope.command")).toBe("disposed");
  });

  it("validates declared textCommands: refuses core collisions, duplicates, and bad ids (first wins)", () => {
    const report = vi.fn();
    const valid = validateTextCommands(
      [
        { id: "my.wrap", kind: "wrap", open: "[[", close: "]]" },
        { id: "my.wrap", kind: "wrap", open: "{{", close: "}}" }, // duplicate
        { id: "md.bold", kind: "wrap", open: "*", close: "*" }, // collides with core
        { id: "bad id!", kind: "linePrefix", prefix: "> " }, // invalid id
      ],
      report,
    );
    expect(valid).toEqual([{ id: "my.wrap", kind: "wrap", open: "[[", close: "]]" }]);
    expect(report).toHaveBeenCalled();
  });
});
