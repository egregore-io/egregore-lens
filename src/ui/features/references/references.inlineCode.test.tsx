// @vitest-environment jsdom
// References inside inline code ("parser gets the links
// wrong if it has back ticks"): agents wrap ticket numbers, decisions, paths
// and ids in backticks, so `Research Scout` must link the way
// prose does, keeping the code look. Only the reference part links; anything
// that is not a reference in prose stays plain code; fenced blocks keep their
// bytes; a code span still being streamed links nothing until it closes.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceScope, ReferenceText } from "./ReferenceLink";
import { codeSpanReferences, registerScopedReferenceKind } from "./references";

afterEach(cleanup);

async function rendered(content: string, props: Partial<Parameters<typeof StreamdownMarkdown>[0]> = {}) {
  const view = render(<StreamdownMarkdown content={`${content}\n\nEND-MARK`} {...props} />);
  await screen.findByText(/END-MARK/);
  return view.container;
}

const refButtons = (root: Element) => [...root.querySelectorAll("button.lens-ref-link")];
const buttonTexts = (root: Element) => refButtons(root).map((b) => b.textContent);
// A reference the plugin made, live or still waiting for its row's budget slot.
const generated = (root: Element) => [...root.querySelectorAll(".lens-ref-slot, .lens-ref-plain")].map((n) => n.textContent);
const pathLinks = (root: Element) => [...root.querySelectorAll("a[data-lens-local-path-link]")].map((a) => a.textContent);
const webLinks = (root: Element) =>
  [...root.querySelectorAll("a[href^='http']")].map((a) => a.getAttribute("href"));

const SCREENSHOT = [
  "`T-242 r4 Research Scout` (`f483b093`) completed with `peer`'s exact 4 failing sequences and an airtight",
  "`vte::Parser` **canonical** `DimStreamRewriter` blueprint (`vte 0.11.1` is already in `Cargo.lock` — zero new",
  "crates; never forwards raw escape bytes so genuine emphasis can never reach `non_dim`'s `emph` bit).",
  "",
  "Ready to launch `T-242 r4 Builder` the moment `T-156 r2 Builder` (`c8b81b14`) clears the Rust slot.",
].join("\n");

it.each(["Markdown", "plain text"])("%s links inline references and a whole roster name, keeping fenced code literal", async format => {
  const bind = (style: "agent" | "channel", sigil: "@" | "#", name: string) => registerScopedReferenceKind({
    id: `inline/${style}`, grammar: { type: "sigil-name", sigil },
    provider: {
      index: scope => scope.gateway === "g" ? new Map([[name, { id: name, label: name }]]) : null,
      confirm: () => ({}),
    },
    open: () => true,
  });
  const agent = bind("agent", "@", "lens-fixes");
  const channel = bind("channel", "#", "ops");
  try {
    const text = [
      "Ask `@lens-fixes`, ``lens-fixes``, `&ops` or `#ops` about `T-123`, `!T-123`, `D-8` and `/tmp/a.ts`.",
      "`unknown-agent` and `ask lens-fixes` stay code.",
      "",
      "````markdown",
      "`lens-fixes` `T-7`",
      "```",
      "/tmp/fenced.ts",
      "`@lens-fixes` `D-9`",
      "````",
    ].join("\n");
    const { container } = render(<ReferenceScope value={{ gateway: "g" }}>
      {format === "Markdown"
        ? <StreamdownMarkdown content={text} parseIncompleteMarkdown={false} mode="static" />
        : <ReferenceText text={text} code />}
    </ReferenceScope>);
    await waitFor(() => expect([...container.querySelectorAll("[data-chip]")].map(node => node.getAttribute("data-chip")))
      .toEqual(["agent", "agent", "channel", "channel", "ticket", "ticket", "decision", "file"]));
    expect(container.textContent).toContain("unknown-agent");
    expect([...container.querySelectorAll("[data-chip=agent]")].map(chip => chip.textContent)).toEqual(["@lens-fixes", "lens-fixes"]);
    expect(container.textContent).not.toContain("[/tmp/fenced.ts]");
  } finally {
    agent();
    channel();
  }
});

describe("a reference inside an inline code span links, still code", () => {
  for (const [label, props] of [["with the streaming repair", {}], ["without the streaming repair", { parseIncompleteMarkdown: false }]] as const) {
    it(`the screenshot's message: ticket chips link, nothing else does (${label})`, async () => {
      const root = await rendered(SCREENSHOT, props);
      expect(buttonTexts(root)).toEqual(["T-242", "T-242", "T-156"]);
      // Every link sits inside its code span, which keeps its whole text.
      for (const button of refButtons(root)) expect(button.closest("code")).not.toBeNull();
      const codes = [...root.querySelectorAll("code")].map((code) => code.textContent);
      expect(codes).toEqual(expect.arrayContaining(["T-242 r4 Research Scout", "T-242 r4 Builder", "T-156 r2 Builder"]));
      // The non-references are plain code: no link anywhere near them.
      for (const plain of ["f483b093", "peer", "vte::Parser", "DimStreamRewriter", "vte 0.11.1", "Cargo.lock", "non_dim", "emph", "c8b81b14"]) {
        const code = [...root.querySelectorAll("code")].find((node) => node.textContent === plain);
        expect(code, plain).toBeTruthy();
        expect(code?.querySelector("a, button"), plain).toBeNull();
        expect(code?.closest("a, button"), plain).toBeNull();
      }
      expect(root.querySelectorAll("a[href]").length).toBe(0);
      expect(root.textContent).not.toContain("\uFEFF");
    });
  }

  it("decisions, root paths and web addresses inside a longer code span link only their own part", async () => {
    const root = await rendered([
      "Per `D-8 approved` run `cat /home/operator/x/plan.md | wc -l` then `curl https://example.org/api now`.",
    ].join("\n"));
    expect(buttonTexts(root)).toEqual(["D-8"]);
    expect(pathLinks(root)).toEqual(["/home/operator/x/plan.md"]);
    expect(webLinks(root)).toEqual(["https://example.org/api"]);
    for (const link of root.querySelectorAll("a[href], button.lens-ref-link")) expect(link.closest("code")).not.toBeNull();
    const codes = [...root.querySelectorAll("code")].map((code) => code.textContent);
    expect(codes).toEqual(["D-8 approved", "cat /home/operator/x/plan.md | wc -l", "curl https://example.org/api now"]);
  });

  it("a code span that is exactly a path or a ticket is that reference's chip, not a chip in a code box (approved styles)", async () => {
    const root = await rendered("Read `/home/operator/x/plan.md` and `T-22`.");
    const file = root.querySelector("a.lens-refchip--file")!;
    expect(file.textContent).toBe("/home/operator/x/plan.md");
    expect(file.querySelector("code")).toBeNull();
    expect(file.closest("code")).toBeNull();
    const ticket = screen.getByRole("button", { name: "T-22" });
    expect(ticket.classList.contains("lens-refchip--ticket")).toBe(true);
    expect(ticket.querySelector("code")).toBeNull();
    expect(ticket.closest("code")).toBeNull();
  });

  it("no false links: paths not from the root, word parts, file names, ids and module paths stay plain code", async () => {
    const root = await rendered(
      "`a/b` `src/app.ts` `T-shirt` `T-1.md` `xT-3` `T-0` `/api/v1/users` `vte::Parser` `f483b093` `non_dim` `see a/T-4/b`",
    );
    expect(buttonTexts(root)).toEqual([]);
    expect(root.querySelectorAll("a[href]").length).toBe(0);
  });

  it("fenced and multi-line code blocks are not touched", async () => {
    const root = await rendered("```\nT-242 r4 Research Scout\n/home/operator/x/plan.md\n```\n\n````md\n`T-9 inside`\n````");
    expect(buttonTexts(root)).toEqual([]);
    expect(root.querySelectorAll("pre a, pre button").length).toBe(0);
    expect(root.innerHTML).not.toContain("lens-ref");
  });
});

describe("streaming: a code span still open links nothing", () => {
  it("never links a partial ticket while the backtick is unclosed, and links once it closes", async () => {
    const full = "Ready to launch `T-242 r4 Builder` the moment `T-156` clears.";
    const view = render(<StreamdownMarkdown content={full.slice(0, 1)} mode="streaming" parseIncompleteMarkdown />);
    for (let end = 2; end <= full.length; end += 1) {
      const prefix = full.slice(0, end);
      view.rerender(<StreamdownMarkdown content={prefix} mode="streaming" parseIncompleteMarkdown />);
      const open = (prefix.match(/`/g)?.length ?? 0) % 2 === 1;
      const texts = generated(view.container);
      // Only ever whole, final references: never T-2, T-24 or T-15.
      for (const text of texts) expect(["T-242", "T-156"], `${prefix} -> ${text}`).toContain(text);
      if (open) {
        // The span being written links nothing yet (an earlier closed one may).
        expect(texts.length, prefix).toBe(prefix.includes("Builder`") ? 1 : 0);
      }
      expect(view.container.textContent).not.toContain("\uFEFF");
    }
    await screen.findByText(/clears\./);
    await waitFor(() => expect(buttonTexts(view.container)).toEqual(["T-242", "T-156"]));
  });
});

describe("plain text (comments, board cards) does the same", () => {
  // an authored web link is chat's web link (its label, its
  // address, the in-app browser); references inside its label stay its words.
  it.each(["", " plus `ordinary`"])("draws an authored web link as chat does, regardless of adjacent code (%s)", (extra) => {
    const text = "[see T-242 here](https://example.org/) and T-156" + extra;
    const { container } = render(<ReferenceText text={text} />);
    expect(buttonTexts(container)).toEqual(["T-156"]);
    const web = screen.getByRole("link", { name: "see T-242 here" });
    expect(web.getAttribute("href")).toBe("https://example.org/");
    expect(web.classList.contains("lens-markdown-link-web")).toBe(true);
    expect(container.textContent).toBe("see T-242 here and T-156" + extra);
  });

  it("a backticked span with a reference keeps its code look and links only the reference", () => {
    const { container } = render(
      <p><ReferenceText text="Done: `T-242 r4 Research Scout` (`f483b093`) and `vte 0.11.1`." /></p>,
    );
    expect(buttonTexts(container)).toEqual(["T-242"]);
    expect(refButtons(container)[0].closest("code")?.textContent).toBe("T-242 r4 Research Scout");
    expect(container.textContent).toBe("Done: T-242 r4 Research Scout (`f483b093`) and `vte 0.11.1`.");
  });
});

describe("codeSpanReferences", () => {
  const parts = (value: string) => codeSpanReferences(value).map((span) => value.slice(span.start, span.end));

  it("finds what prose finds, plus root paths and web addresses, inside one code span", () => {
    expect(parts("T-242 r4 Research Scout")).toEqual(["T-242"]);
    expect(parts("T-156 r2 Builder")).toEqual(["T-156"]);
    expect(parts("cat /home/operator/x.md")).toEqual(["/home/operator/x.md"]);
    expect(parts("open https://example.org/x, then")).toEqual(["https://example.org/x"]);
    expect(parts("see ~/notes/plan.md")).toEqual(["~/notes/plan.md"]);
    expect(parts("visit lens.localhost:1463/x")).toEqual(["lens.localhost:1463/x"]);
  });

  it("finds nothing in code that is not a reference in prose", () => {
    for (const value of ["vte 0.11.1", "Cargo.lock", "non_dim", "f483b093", "vte::Parser", "a/b", "T-shirt", "src/T-4/x", "--file=/home/x/y"]) {
      expect(parts(value), value).toEqual([]);
    }
  });

  it("handles balanced brackets and trailing punctuation/quotes inside inline code spans", () => {
    expect(parts("cat /home/operator/report(1).pdf!")).toEqual(["/home/operator/report(1).pdf"]);
    expect(parts('"/home/operator/x.md"')).toEqual(["/home/operator/x.md"]);
    expect(parts("(/home/operator/x[1].md):")).toEqual(["/home/operator/x[1].md"]);
    expect(parts("(/home/operator/dir(1))")).toEqual(["/home/operator/dir(1)"]);
  });
});
