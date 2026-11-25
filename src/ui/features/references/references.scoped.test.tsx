// @vitest-environment jsdom
// Reviewer hold on 4a32c944 (R1 and the port note): a plugin kind's owner
// cannot keep its grammar after unbinding by throwing, nor defeat the click
// re-check or crash the link with a malformed entry; a local address names a
// real port only.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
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

const coordinator = () => new Map([["triage", { id: "a_triage", label: "triage" }]]);

it("an owner whose unsubscribe throws still gives its grammar back, and later notifications change nothing", () => {
  let notify: (() => void) | null = null;
  const { dispose } = bind(coordinator, {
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
  expect(references.referenceFor("@triage")).toBeNull();
  const before = references.scopedReferencesRevision();
  notify!();
  expect(references.scopedReferencesRevision()).toBe(before);
  // The grammar is free for another owner.
  expect(() => bind(coordinator, {}, "test.r1/other")).not.toThrow();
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
  const entry = { id: "a_triage", label: "triage" };
  const { open } = bind(() => new Map([["triage", entry]]));
  render(<Scoped value={{ gateway: "http://g" }}><links.ReferenceText text="ask @triage" /></Scoped>);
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
