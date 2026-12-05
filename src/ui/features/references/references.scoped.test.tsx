// @vitest-environment jsdom
// Reviewer hold on 4a32c944 (R1 and the port note): a plugin kind's owner
// cannot keep its grammar after unbinding by throwing, nor defeat the click
// re-check or crash the link with a malformed entry; a local address names a
// real port only.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import * as references from "./references";
import * as links from "./ReferenceLink";

type Scope = { gateway?: string };
type Entry = { id: string; label: string };
const Scoped = (links as unknown as { ReferenceScope: (props: { value: Scope | null; children: ReactNode }) => ReactNode }).ReferenceScope;
const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    try {
      dispose();
    } catch {
      // A test below checks that unbinding never throws.
    }
  }
  cleanup();
});

function bind(index: (scope: Scope) => ReadonlyMap<string, Entry> | null, extra: Partial<references.ScopedReferenceProvider> = {}, id = "test.r1/agent") {
  const open = vi.fn(() => true);
  const dispose = references.registerScopedReferenceKind({
    id,
    grammar: { type: "sigil-name", sigil: "@" },
    provider: { index, confirm: (token) => ({ target: token }), ...extra },
    open,
  });
  disposers.push(dispose);
  return { open, dispose };
}

const trisha = () => new Map([["trisha", { id: "a_trisha", label: "trisha" }]]);

it("an owner whose unsubscribe throws still gives its grammar back, and later notifications change nothing", () => {
  let notify: (() => void) | null = null;
  const { dispose } = bind(trisha, {
    subscribe: (listener) => {
      notify = listener;
      return () => {
        throw new Error("owner cleanup failed");
      };
    },
  });
  expect(references.isScopedReferenceKind("test.r1/agent")).toBe(true);
  expect(() => dispose()).not.toThrow();
  expect(references.isScopedReferenceKind("test.r1/agent")).toBe(false);
  expect(references.referenceFor("@trisha")).toBeNull();
  const before = references.scopedReferencesRevision();
  notify!();
  expect(references.scopedReferencesRevision()).toBe(before);
  // The grammar is free for another owner.
  expect(() => bind(trisha, {}, "test.r1/other")).not.toThrow();
});

it("an entry without a string id or label resolves to nothing; a throwing label getter does not crash the link", () => {
  bind(() => new Map<string, Entry>([
    ["noid", { label: "noid" } as unknown as Entry],
    ["emptyid", { id: "", label: "emptyid" }],
    ["nolabel", { id: "a_nolabel" } as unknown as Entry],
    ["getter", Object.defineProperty({ id: "a_getter" }, "label", { get() { throw new Error("boom"); } }) as Entry],
  ]));
  const scope = { gateway: "http://g" };
  for (const token of ["noid", "emptyid", "nolabel", "getter"]) {
    const ref = references.referenceFor(`@${token}`)!;
    expect(references.resolveScopedReference(ref, scope)).toBeNull();
  }
  render(<Scoped value={scope}><links.ReferenceText text="ask @getter and @noid" /></Scoped>);
  expect(document.querySelectorAll("button[data-kind]")).toHaveLength(0);
  expect(screen.getByText(/ask @getter and @noid/)).toBeTruthy();
});

it("the click re-check compares a snapshot of the identity, not a live object the owner can change", () => {
  const entry = { id: "a_trisha", label: "trisha" };
  const { open } = bind(() => new Map([["trisha", entry]]));
  render(<Scoped value={{ gateway: "http://g" }}><links.ReferenceText text="ask @trisha" /></Scoped>);
  // The owner swaps the identity under the same object after it was drawn.
  entry.id = "a_impostor";
  fireEvent.click(screen.getByRole("button", { name: /@trisha/ }));
  expect(open).not.toHaveBeenCalled();
});

it("a local address names a real port only", () => {
  expect(references.referenceFor("localhost:65535")?.kind).toBe("address");
  expect(references.referenceFor("nexus.localhost:8080/x")?.kind).toBe("address");
  for (const token of ["localhost:99999", "127.0.0.1:65536", "nexus.localhost:70000", "localhost:0"]) {
    expect(references.referenceFor(token)).toBeNull();
  }
  expect(references.scanReferences("try localhost:99999 or 127.0.0.1:65536 now")).toEqual([]);
});

it("scans qualified @mentions whole without changing other host grammars", () => {
  bind(trisha);
  for (const [id, grammar] of [
    ["test.r1/channel", { type: "sigil-name", sigil: "#" }],
    ["test.r1/message", { type: "prefixed-hex", prefix: "m_" }],
  ] as const) {
    disposers.push(references.registerScopedReferenceKind({
      id, grammar, provider: { index: () => null, confirm: () => null }, open: () => false,
    }));
  }
  const message = "m_a0123456789abcde";
  const input = `(@box@agent-box), @box@agent-box.local. @trisha #work &older ${message}`;
  expect(references.scanReferences(input).map(({ ref, start, end }) => [ref.value, input.slice(start, end)])).toEqual([
    ["box@agent-box", "@box@agent-box"],
    ["box@agent-box.local", "@box@agent-box.local"],
    ["trisha", "@trisha"], ["work", "#work"], ["older", "&older"], [message.slice(2), message],
  ]);
  for (const token of ["@box@9", "@Box@box2.home-1", "@box@a._b", "@box@node.", `@box@${"a".repeat(64)}`]) {
    const ref = references.referenceFor(token);
    expect(ref?.value).toBe(token.slice(1));
    expect(references.referenceFromHref(references.hrefForReference(ref!))).toEqual(ref);
  }
  expect(references.bareCodeAgent("box@agent-box.local")?.value).toBe("box@agent-box.local");
  expect(references.bareCodeAgent("ask box@agent-box.local")?.value).toBeUndefined();
});

it("does not turn parts of a malformed mention, ordinary address, path or URL into agent chips", () => {
  bind(trisha);
  for (const written of [
    "@@box@agent-box", "@box@", "@box@.local", "@box@agent-box@extra", "@box@UPPER",
    `@box@${"a".repeat(65)}`, `@box@${"a".repeat(63)}..local`,
    "box@agent-box", "box@agent-box.local", "prefix@box@agent-box.local", "mailto:@box@agent-box.local",
    "relative/@box@agent-box", "/tmp/@box@agent-box.local", "@box@agent-box.local/notes",
    "https://example.test/@box@agent-box.local", "www.example.test/@box@agent-box",
    "[@box@agent-box.local][missing]",
  ]) {
    expect(references.scanReferences(written).filter(({ ref }) => ref.kind === "test.r1/agent"), written).toEqual([]);
  }
});

it("makes one scoped chip per qualified Markdown mention, including the GFM dotted spelling and bare whole code", async () => {
  const { open } = bind(() => new Map([
    ["box@agent-box", { id: "a_box@agent-box", label: "box@agent-box" }],
    ["box@agent-box.local", { id: "a_box@agent-box.local", label: "box@agent-box.local" }],
    ["box@b._c", { id: "a_box@b._c", label: "box@b._c" }],
  ]));
  const { container } = render(<Scoped value={{ gateway: "http://g" }}>
    <StreamdownMarkdown mode="static" content={[
      "Ask @box@agent-box, **@box@agent-box.local**. Unknown @other@agent-box.local stays literal.",
      "The short @box is ambiguous here. The whole code span `box@agent-box.local` is an exact agent.",
      "Use @box@b._c now.",
      "Email ops@agent-box.local, or [our agent label](mailto:box@agent-box.local).",
      "Leave @<box@agent-box.local> and @[box@agent-box.local](mailto:box@agent-box.local) as written.",
      "Leave [@box@agent-box.local](https://example.test/) and https://example.test/@box@agent-box.local there.",
      "Do not link \\@box@agent-box.local, &#64;box@agent-box.local, /tmp/@box@agent-box.local or [@box@agent-box.local][missing].",
    ].join("\n\n")} />
  </Scoped>);

  const chips = () => [...container.querySelectorAll<HTMLButtonElement>('button[data-kind="test.r1/agent"]')];
  await waitFor(() => expect(chips()).toHaveLength(4));
  expect(chips().map((button) => button.textContent)).toEqual([
    "@box@agent-box", "@box@agent-box.local", "box@agent-box.local", "@box@b._c",
  ]);
  expect(container.querySelector('a[href="mailto:other@agent-box.local"]')).toBeNull();
  expect(container.querySelector('a[href="mailto:ops@agent-box.local"]')?.textContent).toBe("ops@agent-box.local");
  expect(container.querySelector('a[href="https://example.test/"]')?.textContent).toBe("@box@agent-box.local");
  expect(container.textContent).toContain("Unknown @other@agent-box.local stays literal.");
  expect(container.textContent).toContain("The short @box is ambiguous here.");
  fireEvent.click(chips()[1]);
  expect(open).toHaveBeenCalledWith({ target: "box@agent-box.local" }, expect.objectContaining({ id: "a_box@agent-box.local" }));
});
