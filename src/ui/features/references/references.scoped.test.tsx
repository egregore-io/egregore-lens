// @vitest-environment jsdom
// Reviewer hold on 4a32c944 (R1 and the port note): a plugin kind's owner
// cannot keep its grammar after unbinding by throwing, nor defeat the click
// re-check or crash the link with a malformed entry; a local address names a
// real port only.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { resetReferenceDataForTests } from "./chips/referenceData";
import { PEER_COLOURS, peerColour } from "./chips/ReferenceChip";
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
  resetReferenceDataForTests();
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
  fireEvent.click(screen.getByRole("button", { name: /@triage/ }));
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
  bind(coordinator);
  for (const [id, grammar] of [
    ["test.r1/channel", { type: "sigil-name", sigil: "#" }],
    ["test.r1/message", { type: "prefixed-hex", prefix: "m_" }],
  ] as const) {
    disposers.push(references.registerScopedReferenceKind({
      id, grammar, provider: { index: () => null, confirm: () => null }, open: () => false,
    }));
  }
  const message = "m_a0123456789abcde";
  const input = `(@box@other-computer), @box@other-computer.local. @triage #work &older ${message}`;
  expect(references.scanReferences(input).map(({ ref, start, end }) => [ref.value, input.slice(start, end)])).toEqual([
    ["box@other-computer", "@box@other-computer"],
    ["box@other-computer.local", "@box@other-computer.local"],
    ["triage", "@triage"], ["work", "#work"], ["older", "&older"], [message.slice(2), message],
  ]);
  for (const token of ["@box@9", "@Box@box2.home-1", "@box@a._b", "@box@node.", `@box@${"a".repeat(64)}`]) {
    const ref = references.referenceFor(token);
    expect(ref?.value).toBe(token.slice(1));
    expect(references.referenceFromHref(references.hrefForReference(ref!))).toEqual(ref);
  }
  expect(references.bareCodeAgent("box@other-computer.local")?.value).toBe("box@other-computer.local");
  expect(references.bareCodeAgent("ask box@other-computer.local")?.value).toBeUndefined();
});

it("does not turn parts of a malformed mention, ordinary address, path or URL into agent chips", () => {
  bind(coordinator);
  for (const written of [
    "@@box@other-computer", "@box@", "@box@.local", "@box@other-computer@extra", "@box@UPPER",
    `@box@${"a".repeat(65)}`, `@box@${"a".repeat(63)}..local`,
    "box@other-computer", "box@other-computer.local", "prefix@box@other-computer.local", "mailto:@box@other-computer.local",
    "relative/@box@other-computer", "/tmp/@box@other-computer.local", "@box@other-computer.local/notes",
    "https://example.test/@box@other-computer.local", "www.example.test/@box@other-computer",
    "[@box@other-computer.local][missing]",
  ]) {
    expect(references.scanReferences(written).filter(({ ref }) => ref.kind === "test.r1/agent"), written).toEqual([]);
  }
});

it("makes one scoped chip per qualified Markdown mention, including the GFM dotted spelling and bare whole code", async () => {
  const { open } = bind(() => new Map([
    ["box@other-computer", { id: "a_box@other-computer", label: "box@other-computer" }],
    ["box@other-computer.local", { id: "a_box@other-computer.local", label: "box@other-computer.local" }],
    ["box@b._c", { id: "a_box@b._c", label: "box@b._c" }],
  ]));
  const { container } = render(<Scoped value={{ gateway: "http://g" }}>
    <StreamdownMarkdown mode="static" content={[
      "Ask @box@other-computer, **@box@other-computer.local**. Unknown @other@other-computer.local stays literal.",
      "The short @box is ambiguous here. The whole code span `box@other-computer.local` is an exact agent.",
      "Use @box@b._c now.",
      "Email ops@other-computer.local, or [our agent label](mailto:box@other-computer.local).",
      "Leave @<box@other-computer.local> and @[box@other-computer.local](mailto:box@other-computer.local) as written.",
      "Leave [@box@other-computer.local](https://example.test/) and https://example.test/@box@other-computer.local there.",
      "Do not link \\@box@other-computer.local, &#64;box@other-computer.local, /tmp/@box@other-computer.local or [@box@other-computer.local][missing].",
    ].join("\n\n")} />
  </Scoped>);

  const chips = () => [...container.querySelectorAll<HTMLButtonElement>('button[data-kind="test.r1/agent"]')];
  await waitFor(() => expect(chips()).toHaveLength(4));
  expect(chips().map((button) => button.textContent)).toEqual([
    "@box@other-computer", "@box@other-computer.local", "box@other-computer.local", "@box@b._c",
  ]);
  const expectedPeerQualifiers = [
    { qualified: "box@other-computer", node: "other-computer" },
    { qualified: "box@other-computer.local", node: "other-computer.local" },
    { qualified: "box@other-computer.local", node: "other-computer.local" },
    { qualified: "box@b._c", node: "b._c" },
  ];
  for (const [index, chip] of chips().entries()) {
    const { qualified, node } = expectedPeerQualifiers[index]!;
    expect(chip.querySelector(".lens-refchip-label")?.getAttribute("data-label")).toBe("box");
    expect(chip.getAttribute("data-peer-agent")).toBe("true");
    expect(chip.querySelector(".lens-refchip-peer")).not.toBeNull();
    expect(chip.getAttribute("aria-label")).toBe(`@${qualified}`);
    expect(chip.getAttribute("title")).toContain(node);
    expect(chip.getAttribute("data-peer-colour")).toBe(peerColour(node));
  }
  expect(container.querySelector('a[href="mailto:other@other-computer.local"]')).toBeNull();
  expect(container.querySelector('a[href="mailto:ops@other-computer.local"]')?.textContent).toBe("ops@other-computer.local");
  expect(container.querySelector('a[href="https://example.test/"]')?.textContent).toBe("@box@other-computer.local");
  expect(container.textContent).toContain("Unknown @other@other-computer.local stays literal.");
  expect(container.textContent).toContain("The short @box is ambiguous here.");
  fireEvent.click(chips()[1]);
  expect(open).toHaveBeenCalledWith({ target: "box@other-computer.local" }, expect.objectContaining({ id: "a_box@other-computer.local" }));
});

it("distinguishes a local agent from a remote peer namesake visually, on hover/peek, and on click", async () => {
  const { open } = bind(
    () => new Map([
      ["box", { id: "a_box_local", label: "box" }],
      ["box@other-computer", { id: "a_box@other-computer", label: "box@other-computer" }],
    ]),
    {
      peek: (_token, entry) => ({
        type: "agent",
        name: entry.label,
        harness: null,
        state: "online",
        work: null,
      }),
    },
  );
  const { container } = render(
    <Scoped value={{ gateway: "http://g" }}>
      <StreamdownMarkdown mode="static" content="Compare local @box with remote @box@other-computer." />
    </Scoped>,
  );

  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button[data-kind="test.r1/agent"]')];
  await waitFor(() => expect(buttons()).toHaveLength(2));
  const [localChip, remoteChip] = buttons();

  expect(localChip.querySelector(".lens-refchip-label")?.getAttribute("data-label")).toBe("box");
  expect(localChip.getAttribute("data-peer-agent")).toBeNull();
  expect(localChip.querySelector(".lens-refchip-peer")).toBeNull();
  expect(localChip.getAttribute("data-peer-colour")).toBeNull();
  expect(localChip.getAttribute("aria-label")).toBeNull();
  expect(localChip.getAttribute("title")).toBeNull();

  expect(remoteChip.querySelector(".lens-refchip-label")?.getAttribute("data-label")).toBe("box");
  expect(remoteChip.getAttribute("data-peer-agent")).toBe("true");
  expect(remoteChip.querySelector(".lens-refchip-peer")).not.toBeNull();
  expect(remoteChip.getAttribute("data-peer-colour")).toBe(peerColour("other-computer"));
  expect(remoteChip.getAttribute("aria-label")).toBe("@box@other-computer");
  expect(remoteChip.getAttribute("title")).toBe("box@other-computer");

  fireEvent.pointerEnter(remoteChip, { pointerType: "mouse" });
  fireEvent.pointerMove(remoteChip, { pointerType: "mouse" });
  const remotePeek = await screen.findByRole("dialog", { name: "@box@other-computer preview" }, { timeout: 3000 });
  await waitFor(() => expect(remotePeek.querySelector(".lens-peek-loading")).toBeNull());
  expect(remotePeek.querySelector(".lens-peek-who")?.textContent).toBe("box");
  expect(remotePeek.querySelector(".lens-agent-peek-node")?.getAttribute("data-peer-colour")).toBe(peerColour("other-computer"));
  expect(remotePeek.querySelector(".lens-peek-who")?.getAttribute("title")).toBe("box@other-computer");
  const nodeBadge = remotePeek.querySelector(".lens-agent-peek-node");
  expect(nodeBadge?.textContent).toBe("@other-computer");
  expect(nodeBadge?.getAttribute("title")).toBe("Remote node: other-computer");
  fireEvent.pointerLeave(remoteChip, { pointerType: "mouse" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "@box@other-computer preview" })).toBeNull());

  fireEvent.pointerEnter(localChip, { pointerType: "mouse" });
  fireEvent.pointerMove(localChip, { pointerType: "mouse" });
  const localPeek = await screen.findByRole("dialog", { name: "@box preview" }, { timeout: 3000 });
  await waitFor(() => expect(localPeek.querySelector(".lens-peek-loading")).toBeNull());
  expect(localPeek.querySelector(".lens-peek-who")?.textContent).toBe("box");
  expect(localPeek.querySelector(".lens-agent-peek-node")).toBeNull();
  fireEvent.pointerLeave(localChip, { pointerType: "mouse" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "@box preview" })).toBeNull());

  fireEvent.click(localChip);
  fireEvent.click(remoteChip);
  expect(open.mock.calls).toEqual([
    [{ target: "box" }, expect.objectContaining({ id: "a_box_local", label: "box" })],
    [{ target: "box@other-computer" }, expect.objectContaining({ id: "a_box@other-computer", label: "box@other-computer" })],
  ]);
});

it("keeps peer chip short name and peer glyph inside a longer inline code span", async () => {
  bind(() => new Map([
    ["box", { id: "a_box_local", label: "box" }],
    ["box@other-computer", { id: "a_box@other-computer", label: "box@other-computer" }],
  ]));
  const { container } = render(
    <Scoped value={{ gateway: "http://g" }}>
      <StreamdownMarkdown mode="static" content="Run `ask @box@other-computer now` and `ask @box now`." />
    </Scoped>,
  );

  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button[data-kind="test.r1/agent"]')];
  await waitFor(() => expect(buttons()).toHaveLength(2));
  const [peerInCode, localInCode] = buttons();

  expect(peerInCode.closest("code")).not.toBeNull();
  expect(peerInCode.textContent).toBe("@box@other-computer");
  expect(peerInCode.querySelector(".lens-refchip-label")?.getAttribute("data-label")).toBe("box");
  expect(peerInCode.getAttribute("data-peer-agent")).toBe("true");
  expect(peerInCode.querySelector(".lens-refchip-peer")).not.toBeNull();
  expect(peerInCode.getAttribute("aria-label")).toBe("@box@other-computer");
  expect(peerInCode.getAttribute("title")).toBe("box@other-computer");

  expect(localInCode.closest("code")).not.toBeNull();
  expect(localInCode.getAttribute("data-peer-agent")).toBeNull();
  expect(localInCode.querySelector(".lens-refchip-peer")).toBeNull();
});

it("gives each peer connection one stable palette colour", () => {
  // Same node, any spelling: the same colour, every time.
  expect(peerColour("other-computer")).toBe(peerColour("other-computer"));
  expect(peerColour("Other-Computer")).toBe(peerColour("other-computer"));
  expect(peerColour("other-computer.local")).toBe(peerColour("other-computer"));
  expect(peerColour("other-computer.")).toBe(peerColour("other-computer"));
  // Always a palette colour, and different nodes spread across the palette.
  const nodes = ["workstation", "other-computer", "studio-mac", "ci-runner", "cloud-1", "cloud-2", "laptop", "b._c"];
  for (const node of nodes) expect(PEER_COLOURS).toContain(peerColour(node));
  expect(new Set(nodes.map(peerColour)).size).toBeGreaterThan(3);
});

it("styles every peer colour over the default peer tint", () => {
  const css = readFileSync(resolve(__dirname, "./chips/chips.css"), "utf8");
  const fallback = css.indexOf('.lens-refchip[data-peer-agent="true"] { --refchip-peer-c: var(--lens-md-link); }');
  expect(fallback).toBeGreaterThan(-1);
  for (const colour of PEER_COLOURS) {
    // Same specificity as the fallback and after it, so the connection colour wins.
    const rule = `:is(.lens-refchip, .lens-agent-peek-node)[data-peer-colour="${colour}"] { --refchip-peer-c: var(--lens-project-${colour}); }`;
    expect(css.indexOf(rule)).toBeGreaterThan(fallback);
  }
});

it("keeps peer chip and peek node text readable on Paper and Obsidian, bright hues included", () => {
  const css = readFileSync(resolve(__dirname, "./chips/chips.css"), "utf8");
  const tokens = readFileSync(resolve(__dirname, "../../design/foundations/tokens.css"), "utf8");

  // Text never takes the peer hue: only fills, borders, the avatar ring and the badge edge do.
  for (const declaration of css.match(/(?:^|[;{\s])(?:color|--refchip-ink)\s*:[^;]*;/g) ?? []) {
    expect(declaration).not.toContain("--refchip-peer-c");
  }

  type Rgb = [number, number, number];
  const hex = (value: string): Rgb => [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)) as Rgb;
  const mix = (a: Rgb, b: Rgb, share: number): Rgb => a.map((c, i) => c * share + b[i]! * (1 - share)) as Rgb;
  const luminance = (rgb: Rgb) => {
    const [r, g, b] = rgb.map((c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: Rgb, b: Rgb) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  const token = (block: string, name: string) => {
    const found = block.match(new RegExp(`--lens-${name}:\\s*(#[0-9a-f]{6})`, "i"));
    if (!found) throw new Error(`token ${name} is not a plain hex in this block`);
    return hex(found[1]!);
  };
  const light = tokens.slice(tokens.indexOf(':root[data-theme="light"] {'));
  const themes = [
    // Obsidian: white ink on the chip's strongest (hover/open) peer fill over the page.
    { name: "obsidian", bg: token(tokens, "bg-primary"), ink: token(tokens, "text-primary"), badgeInk: token(tokens, "text-secondary"), fill: 0.2 },
    // Paper: dark ink on its strongest (hover/open) peer fill over the page.
    // Paper's text-secondary is color-mix(#f6f3ec 8%, #1a1916): its page with 8% weight.
    { name: "paper", bg: token(light, "bg-primary"), ink: token(light, "text-primary"),
      badgeInk: mix(token(light, "bg-primary"), token(light, "text-primary"), 0.08), fill: 0.17 },
  ];
  for (const theme of themes) {
    for (const colour of PEER_COLOURS) {
      const hue = token(tokens, `project-${colour}`);
      // Chip label at hover/open (the strongest fill) and the peek's node badge (12% fill).
      expect(contrast(theme.ink, mix(hue, theme.bg, theme.fill)), `${theme.name} ${colour} chip`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(theme.badgeInk, mix(hue, theme.bg, 0.12)), `${theme.name} ${colour} badge`).toBeGreaterThanOrEqual(4.5);
    }
  }
});
