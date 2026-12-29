// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessNoticeTurn } from "./harnessNotice";
import {
  AGENT_ID,
  AGENT_SHAPE_A,
  AGENT_SHAPE_B,
  reminder,
  TASK,
  taskNotification,
  WRAPPED_TASK,
} from "./harnessNoticeFixtures";
import { makeNexusSignalTurn } from "./signalTile";

const SignalTurn = makeNexusSignalTurn();

const BATCH = [
  '<nexus-batch dms="1" thread="1" total="2" receiver="s_inspector">',
  '  <nexus from="Implementer" kind="agent" scope="dm" id="m_dm" target="dm:s_inspector" receiver="s_inspector">DM update body</nexus>',
  '  <nexus from="inspector" kind="agent" scope="thread" id="m_thread" target="thread:Lens Team" receiver="s_inspector" thread="Lens Team">Thread update body</nexus>',
  "</nexus-batch>",
].join("\n");

afterEach(() => {
  cleanup();
});

describe("bus signal tile markup (pinned across the shared tile shell)", () => {
  it("renders the same collapsed and expanded markup", () => {
    const { container } = render(<SignalTurn content={BATCH} role="user" />);
    expect(container.innerHTML).toMatchInlineSnapshot(`"<div class="nx-signal-turn u-stack u-min-w-0" data-testid="nexus-signal"><div class="nx-signal-tile" data-tone="dm"><div class="nx-signal-head" data-clickable="true"><span class="nx-signal-glyph" aria-hidden="true">✉</span><span class="nx-signal-sum">nexus <button type="button" class="nx-signal-chan nx-signal-lane-link">· DM</button><span class="lens-tool-envelope-person"><span class="lens-tool-envelope-dot">IM</span>Implementer</span></span><span class="nx-signal-tag">nexus</span><button type="button" class="nx-signal-lane-link" aria-controls=":r0:" aria-expanded="false" aria-label="Nexus message from Implementer"><span class="nx-signal-caret" data-open="false">⌄</span></button></div><div class="nx-signal-preview"><span data-markdown-pending="true">DM update body</span></div></div><div class="nx-signal-tile" data-tone="post"><div class="nx-signal-head" data-clickable="true"><span class="nx-signal-glyph" aria-hidden="true">⬡</span><span class="nx-signal-sum">nexus <button type="button" class="nx-signal-chan nx-signal-lane-link">· # Lens Team</button><span class="lens-tool-envelope-person"><span class="lens-tool-envelope-dot">IN</span>inspector</span></span><span class="nx-signal-tag">nexus</span><button type="button" class="nx-signal-lane-link" aria-controls=":r1:" aria-expanded="false" aria-label="Nexus message from inspector"><span class="nx-signal-caret" data-open="false">⌄</span></button></div><div class="nx-signal-preview"><span data-markdown-pending="true">Thread update body</span></div></div></div>"`);
    fireEvent.click(screen.getByRole("button", { name: /nexus message from Implementer/i }));
    expect(container.innerHTML).toMatchInlineSnapshot(`"<div class="nx-signal-turn u-stack u-min-w-0" data-testid="nexus-signal"><div class="nx-signal-tile" data-tone="dm"><div class="nx-signal-head" data-clickable="true"><span class="nx-signal-glyph" aria-hidden="true">✉</span><span class="nx-signal-sum">nexus <button type="button" class="nx-signal-chan nx-signal-lane-link">· DM</button><span class="lens-tool-envelope-person"><span class="lens-tool-envelope-dot">IM</span>Implementer</span></span><span class="nx-signal-tag">nexus</span><button type="button" class="nx-signal-lane-link" aria-controls=":r0:" aria-expanded="true" aria-label="Nexus message from Implementer"><span class="nx-signal-caret" data-open="true">⌄</span></button></div><div class="nx-signal-preview"><span data-markdown-pending="true">DM update body</span></div><div class="nx-signal-body" id=":r0:"><dl class="lens-tool-envelope"><dt>from</dt><dd><span class="lens-tool-envelope-person"><span class="lens-tool-envelope-dot">IM</span>Implementer<button type="button" class="lens-tool-envelope-via nx-signal-lane-link">· DM</button></span></dd><dt>recvd</dt><dd class="lens-tool-envelope-sent">m_dm</dd></dl></div></div><div class="nx-signal-tile" data-tone="post"><div class="nx-signal-head" data-clickable="true"><span class="nx-signal-glyph" aria-hidden="true">⬡</span><span class="nx-signal-sum">nexus <button type="button" class="nx-signal-chan nx-signal-lane-link">· # Lens Team</button><span class="lens-tool-envelope-person"><span class="lens-tool-envelope-dot">IN</span>inspector</span></span><span class="nx-signal-tag">nexus</span><button type="button" class="nx-signal-lane-link" aria-controls=":r1:" aria-expanded="false" aria-label="Nexus message from inspector"><span class="nx-signal-caret" data-open="false">⌄</span></button></div><div class="nx-signal-preview"><span data-markdown-pending="true">Thread update body</span></div></div></div>"`);
  });
});

function tiles(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(".nx-signal-tile"));
}

function head(tile: HTMLElement): HTMLElement {
  return tile.querySelector<HTMLElement>(":scope > .nx-signal-head")!;
}

function caret(tile: HTMLElement): HTMLButtonElement {
  return head(tile).lastElementChild as HTMLButtonElement;
}

function rows(tile: HTMLElement): Array<string | null> {
  return Array.from(tile.querySelectorAll(".nx-signal-body dt"), (node) => node.textContent);
}

describe("harness notice tiles (the same tile shell as bus messages)", () => {
  it("renders a task notice collapsed in the tile shell, caret button at the right", () => {
    const { container } = render(<HarnessNoticeTurn content={TASK} role="user" />);
    const [tile] = tiles(container);
    expect(tiles(container)).toHaveLength(1);
    expect(container.firstElementChild?.className).toBe("nx-signal-turn u-stack u-min-w-0");
    expect(tile!.getAttribute("data-tone")).toBe("post");
    expect(Array.from(head(tile!).children, (node) => node.className)).toEqual([
      "nx-signal-glyph",
      "nx-signal-sum",
      "nx-signal-tag",
      "nx-signal-lane-link",
    ]);
    expect(head(tile!).querySelector(".nx-signal-glyph")?.textContent).toBe("◷");
    expect(head(tile!).querySelector(".nx-signal-tag")?.textContent).toBe("task");
    expect(head(tile!).querySelector(".nx-signal-sum")?.textContent).toContain(
      'Agent "ACP branch: carry cap fix, classify failures" finished',
    );
    const badge = head(tile!).querySelector(".lens-status-badge");
    expect(badge?.textContent).toBe("completed");
    expect(badge?.getAttribute("data-tone")).toBe("good");
    expect(caret(tile!).tagName).toBe("BUTTON");
    expect(caret(tile!).getAttribute("aria-expanded")).toBe("false");
    expect(caret(tile!).getAttribute("aria-label")).toBe(
      'Task notification: Agent "ACP branch: carry cap fix, classify failures" finished, completed',
    );
    expect(tile!.querySelector(".nx-signal-body")).toBeNull();
    expect(container.textContent).not.toContain("LAST-LINE-SENTINEL");
    expect(container.textContent).not.toContain("chars");
  });

  it("expands a task to its result, every field in source order, the context and the verbatim source", async () => {
    const original = `\n${WRAPPED_TASK}  \n`;
    const { container } = render(<HarnessNoticeTurn content={original} role="user" />);
    const [tile] = tiles(container);
    fireEvent.click(caret(tile!));
    expect(caret(tile!).getAttribute("aria-expanded")).toBe("true");
    expect(caret(tile!).getAttribute("aria-controls")).toBe(tile!.querySelector(".nx-signal-body")?.id);
    expect(rows(tile!)).toEqual([
      "result",
      "task-id",
      "tool-use-id",
      "output-file",
      "status",
      "summary",
      "note",
      "usage",
      "reminder",
      "source",
    ]);
    await waitFor(() => expect(tile!.querySelector("h2")?.textContent).toBe("ACP branch report"));
    const values = Array.from(tile!.querySelectorAll("dd"), (node) => node.textContent);
    expect(values).toContain('kind="hint" · A task-notification fires each time a background task changes state.');
    expect(values).toContain("subagent_tokens 168876 · tool_uses 75 · duration_ms 993995");
    expect(tile!.querySelector(".lens-tool-envelope")?.getAttribute("data-variant")).toBe("notice");
    const source = tile!.querySelector<HTMLDetailsElement>("details")!;
    expect(source.querySelector("pre")).toBeNull();
    source.open = true;
    fireEvent(source, new Event("toggle"));
    await waitFor(() => expect(source.querySelector("pre.lens-raw-code")?.textContent).toBe(original));
  });

  it("gives several tasks in one reminder one tile each, with the source once", () => {
    const content = reminder(
      [
        taskNotification("t1", 'Agent "one" finished', "completed"),
        taskNotification("t2", 'Agent "two" failed', "failed"),
      ].join("\n"),
    );
    const { container } = render(<HarnessNoticeTurn content={content} role="user" />);
    expect(tiles(container)).toHaveLength(2);
    for (const tile of tiles(container)) fireEvent.click(caret(tile));
    expect(container.querySelectorAll("details")).toHaveLength(1);
    expect(
      Array.from(container.querySelectorAll(".lens-status-badge"), (badge) => badge.getAttribute("data-tone")),
    ).toEqual(["good", "danger"]);
  });

  it.each([
    ["shape A", AGENT_SHAPE_A],
    ["shape B", AGENT_SHAPE_B],
  ])("renders an agent message (%s) with the sender as reported text only", async (_label, content) => {
    const { container } = render(<HarnessNoticeTurn content={content} role="user" />);
    const [tile] = tiles(container);
    expect(tile!.getAttribute("data-tone")).toBe("dm");
    expect(head(tile!).querySelector(".nx-signal-glyph")?.textContent).toBe("◈");
    expect(head(tile!).querySelector(".nx-signal-tag")?.textContent).toBe("agent");
    // Reported, not verified: no person chip, no lane link, no side chat.
    expect(tile!.querySelector(".lens-tool-envelope-person")).toBeNull();
    expect(head(tile!).querySelectorAll("button")).toHaveLength(1);
    const chip = head(tile!).querySelector(".lens-status-badge")!;
    expect(chip.textContent).toBe(AGENT_ID);
    expect(chip.getAttribute("title")).toBe(`reported sender ${AGENT_ID}`);
    expect(caret(tile!).getAttribute("aria-label")).toBe(`Agent message, reported sender ${AGENT_ID}`);
    // D-45: folded by default, which subagent and that it
    // reported in the head; the report's text is one click away.
    expect(head(tile!).querySelector(".nx-signal-sum")?.textContent).toContain("subagent");
    expect(head(tile!).querySelector(".nx-signal-sum")?.textContent).toContain("reported");
    expect(tile!.querySelector(".nx-signal-preview")).toBeNull();
    expect(tile!.querySelector(".nx-signal-body")).toBeNull();
    fireEvent.click(caret(tile!));
    await waitFor(() => expect(tile!.querySelector("[data-testid='nexus-subagent-report'] strong")?.textContent).toBe("two"));
    expect(rows(tile!)).toEqual(["reported", "note", "source"]);
    expect(tile!.querySelectorAll("button")).toHaveLength(1);
    const source = tile!.querySelector<HTMLDetailsElement>("details")!;
    source.open = true;
    fireEvent(source, new Event("toggle"));
    await waitFor(() => expect(source.querySelector("pre")?.textContent).toBe(content));
  });

  it("lets an agent head shrink in a narrow pane: the label and the id chip truncate", () => {
    const { container } = render(<HarnessNoticeTurn content={AGENT_SHAPE_A} role="user" />);
    const sum = head(tiles(container)[0]!).querySelector(".nx-signal-sum")!;
    expect(sum.firstElementChild?.className).toBe("u-min-w-0 u-truncate");
    const chip = sum.querySelector(".lens-status-badge")!;
    expect(chip.className).not.toContain("u-shrink-0");
    expect(chip.className).toContain("u-min-w-0");
    expect(chip.firstElementChild?.className).toBe("u-truncate");
  });

  it("hides an opaque reported internal id and truncates a long human sender label in the chip", () => {
    const opaqueId = "a26b2f2c74e33c021a26b2f2c74e33c021";
    const { container: opaqueContainer } = render(
      <HarnessNoticeTurn content={AGENT_SHAPE_A.replace(AGENT_ID, opaqueId)} role="user" />,
    );
    const [opaqueTile] = tiles(opaqueContainer);
    const opaqueChip = head(opaqueTile!).querySelector(".lens-status-badge")!;
    expect(opaqueChip.textContent).toBe("Agent without a name");
    expect(opaqueChip.getAttribute("title")).not.toContain(opaqueId);
    expect(caret(opaqueTile!).getAttribute("aria-label")).not.toContain(opaqueId);

    const longName = "research-coordinator-long-display-name";
    const { container } = render(
      <HarnessNoticeTurn content={AGENT_SHAPE_A.replace(AGENT_ID, longName)} role="user" />,
    );
    const [tile] = tiles(container);
    const chip = head(tile!).querySelector(".lens-status-badge")!;
    expect(chip.textContent).toContain("…");
    expect(chip.getAttribute("title")).toBe(`reported sender ${longName}`);
    expect(caret(tile!).getAttribute("aria-label")).toBe(`Agent message, reported sender ${longName}`);
  });

  it("toggles exactly once from the caret or the head, and stays open across re-renders", () => {
    const { container, rerender } = render(<HarnessNoticeTurn content={TASK} role="user" />);
    const [tile] = tiles(container);
    fireEvent.click(caret(tile!));
    expect(tile!.querySelector(".nx-signal-body")).not.toBeNull();
    fireEvent.click(head(tile!));
    expect(tile!.querySelector(".nx-signal-body")).toBeNull();
    fireEvent.click(head(tile!));
    rerender(<HarnessNoticeTurn content={TASK} role="user" />);
    expect(tiles(container)[0]!.querySelector(".nx-signal-body")).not.toBeNull();
  });

  it("stacks with bus tiles as identical elements", () => {
    const { container } = render(
      <>
        <SignalTurn content={BATCH} role="user" />
        <HarnessNoticeTurn content={AGENT_SHAPE_A} role="user" />
        <HarnessNoticeTurn content={TASK} role="user" />
      </>,
    );
    const turns = Array.from(container.children, (node) => node.className);
    expect(turns).toEqual(Array(3).fill("nx-signal-turn u-stack u-min-w-0"));
    const shells = tiles(container).map((tile) => [
      tile.className,
      Array.from(head(tile).children, (node) => node.className).join(" "),
    ]);
    expect(new Set(shells.map((shell) => shell.join("|"))).size).toBe(1);
  });

  it("renders unparseable content readably instead of blank", () => {
    const { container } = render(<HarnessNoticeTurn content="plain words only" role="user" />);
    expect(tiles(container)).toHaveLength(0);
    expect(container.textContent).toContain("plain words only");
  });
});
