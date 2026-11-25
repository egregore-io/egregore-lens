// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import * as lensPluginPublic from "@lens/plugin";
import { EDITOR_LIMITS } from "@lens/plugin";
import {
  createEditorPlaneContract,
  createEditorPlaneLifetime,
} from "../editor-plane";

describe("kernel:editor-plane plugin door", () => {
  it("exposes EDITOR_LIMITS on @lens/plugin without exposing Editor or CodeMirror internals", () => {
    expect(EDITOR_LIMITS.documentsPerOwner).toBe(64);
    expect(EDITOR_LIMITS.contributionDeadlineMs).toBe(150);
    expect("Editor" in lensPluginPublic).toBe(false);
    expect("LensEditor" in lensPluginPublic).toBe(false);
    expect("createEditorPlaneContract" in lensPluginPublic).toBe(false);
  });

  it("enforces the 64-document per-owner limit and frees slots on dispose", () => {
    const lifetime = createEditorPlaneLifetime("lens.test.editor");
    const plane = createEditorPlaneContract(lifetime);
    expect(plane.version).toBe(1);
    expect(plane.facilities.menu.available).toBe(true);
    expect(plane.facilities.search.available).toBe(true);

    const opened = [];
    for (let i = 0; i < EDITOR_LIMITS.documentsPerOwner; i += 1) {
      const res = plane.openDocument({ label: `doc-${i}.md`, text: `hello ${i}` });
      expect(res.status).toBe("ok");
      if (res.status === "ok") opened.push(res.document);
    }

    // 65th document is refused with { status: "limit" }
    expect(plane.openDocument({ label: "overflow.md", text: "nope" })).toEqual({
      status: "limit",
    });

    // Disposing one frees a slot
    opened[0].dispose({ unsaved: "consumer-owns" });
    const replacement = plane.openDocument({ label: "reopened.md", text: "ok" });
    expect(replacement.status).toBe("ok");

    lifetime.retire();
  });

  it("delivers final reason:'dispose' notices on activation retirement and refuses later opens", () => {
    const lifetime = createEditorPlaneLifetime("lens.test.retire");
    const plane = createEditorPlaneContract(lifetime);

    const notices: Array<{ reason: string; text: string }> = [];
    const res = plane.openDocument({
      label: "draft.md",
      text: "initial",
      onChange: (notice) => {
        notices.push({ reason: notice.reason, text: notice.text });
      },
    });
    expect(res.status).toBe("ok");
    if (res.status !== "ok") throw new Error("expected ok");

    // Mutate so a notice is pending
    const rep = res.document.replaceRange({
      target: { from: 0, to: 7 },
      expectText: "initial",
      insert: "edited",
    });
    expect(rep.status).toBe("applied");

    // Retiring the activation must dispose the document AND deliver its final dispose notice
    lifetime.retire();
    expect(res.document.state().disposed).toBe(true);
    expect(notices).toEqual([{ reason: "dispose", text: "edited" }]);

    // Subsequent openDocument returns retired
    expect(plane.openDocument({ label: "after.md", text: "" })).toEqual({
      status: "retired",
    });
  });

  it("renders activation-bound Editor inert after retirement and refuses foreign documents", () => {
    const lifeA = createEditorPlaneLifetime("lens.test.a");
    const lifeB = createEditorPlaneLifetime("lens.test.b");
    const planeA = createEditorPlaneContract(lifeA);
    const planeB = createEditorPlaneContract(lifeB);

    const docB = planeB.openDocument({ label: "b.md", text: "from B" });
    if (docB.status !== "ok") throw new Error("expected ok");

    // Passing docB to planeA.Editor is refused
    const { unmount } = render(
      <planeA.Editor
        document={docB.document}
        presentation={{ ariaLabel: "Foreign", mode: "prose" }}
      />,
    );
    expect(screen.getByRole("status").textContent).toMatch(/not belong|unavailable|inactive/i);
    unmount();

    // Retiring lifeA makes planeA.Editor render inert
    const docA = planeA.openDocument({ label: "a.md", text: "from A" });
    if (docA.status !== "ok") throw new Error("expected ok");
    lifeA.retire();
    const { unmount: unmountA } = render(
      <planeA.Editor
        document={docA.document}
        presentation={{ ariaLabel: "Retired", mode: "prose" }}
      />,
    );
    expect(screen.getByRole("status").textContent).toMatch(/no longer active|closed/i);
    unmountA();

    lifeB.retire();
    void vi;
  });
});
