// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { makeNexusSignalTurn } from "./signalTile";

const SignalTurn = makeNexusSignalTurn();

const BATCH = [
  '<nexus-batch dms="1" thread="1" total="2" receiver="s_auditor">',
  '  <nexus from="Checker" kind="agent" scope="dm" id="m_dm" target="dm:s_auditor" receiver="s_auditor">DM update body</nexus>',
  '  <nexus from="auditor" kind="agent" scope="thread" id="m_thread" target="thread:Lens Team" receiver="s_auditor" thread="Lens Team">Thread update body</nexus>',
  "</nexus-batch>",
].join("\n");

function tiles(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(".nx-signal-tile"));
}

describe("nexus signal tile (D5)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders each bus block collapsed by default with its sender in the head and its text under it", () => {
    const { container } = render(
      <SignalTurn content={BATCH} role="user" timestamp={1} />,
    );
    const rendered = tiles(container);
    expect(rendered).toHaveLength(2);
    for (const tile of rendered) {
      expect(tile.querySelector(".nx-signal-body")).toBeNull();
    }
    const heads = rendered.map((tile) => tile.querySelector(".nx-signal-head"));
    expect(heads[0]?.querySelector(".lens-tool-envelope-person")?.textContent).toContain("Checker");
    expect(heads[1]?.querySelector(".lens-tool-envelope-person")?.textContent).toContain("auditor");
    // The message text reads without expanding.
    expect(rendered[0]!.querySelector(".nx-signal-preview")?.textContent).toBe("DM update body");
    expect(rendered[1]!.querySelector(".nx-signal-preview")?.textContent).toBe("Thread update body");
  });

  it("expands to the FROM / RECVD envelope through a named toggle", async () => {
    const { container } = render(
      <SignalTurn content={BATCH} role="user" timestamp={1} />,
    );
    const toggle = screen.getByRole("button", { name: /nexus message from auditor/i });
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const tile = tiles(container)[1]!;
    const body = tile.querySelector(".nx-signal-body");
    expect(body).not.toBeNull();
    expect(toggle.getAttribute("aria-controls")).toBe(body?.id);
    expect(
      Array.from(body!.querySelectorAll("dt"), (node) => node.textContent),
    ).toEqual(["from", "recvd"]);
    await waitFor(() => expect(body!.textContent).toContain("m_thread"));
    // The other tile stays collapsed: state is per tile.
    expect(tiles(container)[0]!.querySelector(".nx-signal-body")).toBeNull();
  });

  it("keeps a tile open across re-renders while the turn grows", () => {
    const { container, rerender } = render(
      <SignalTurn content={BATCH} role="user" timestamp={1} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /nexus message from Checker/i }));
    rerender(
      <SignalTurn content={`${BATCH}\nmore streamed text`} role="user" timestamp={1} />,
    );
    expect(tiles(container)[0]!.querySelector(".nx-signal-body")).not.toBeNull();
    expect(tiles(container)[1]!.querySelector(".nx-signal-body")).toBeNull();
  });

  it("still toggles from a click anywhere on the head", () => {
    const { container } = render(
      <SignalTurn content={BATCH} role="user" timestamp={1} />,
    );
    const head = tiles(container)[0]!.querySelector<HTMLElement>(".nx-signal-head")!;
    fireEvent.click(head);
    expect(tiles(container)[0]!.querySelector(".nx-signal-body")).not.toBeNull();
    fireEvent.click(head);
    expect(tiles(container)[0]!.querySelector(".nx-signal-body")).toBeNull();
  });
});
