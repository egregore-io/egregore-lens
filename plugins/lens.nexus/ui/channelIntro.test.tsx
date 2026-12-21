// @vitest-environment jsdom
// The channel intro hero (#39, Operator's approved wire look): a `#` glyph tile,
// the channel name, and "The start of #<name>." at the top of the transcript —
// rendered as a PLUGIN row kind through the chat render registry, zero core
// surgery.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ChannelIntroTurn } from "./channelIntro";

afterEach(cleanup);

function renderIntro(channel: string) {
  return render(
    <ChannelIntroTurn
      content=""
      layoutWidth={720}
      metadata={{ channel, source: "nexus" }}
      timestamp={0}
      role="assistant"
    />,
  );
}

describe("ChannelIntroTurn", () => {
  it("renders the hero: glyph, channel name, start line", () => {
    renderIntro("core-leads");
    const hero = document.querySelector('[data-testid="channel-intro"]');
    expect(hero).not.toBeNull();
    expect(hero!.querySelector(".nx-channel-intro-glyph")?.textContent).toBe("#");
    expect(screen.getByText("#core-leads")).toBeTruthy();
    expect(screen.getByText(/The start of #core-leads/)).toBeTruthy();
  });

  it("tolerates a missing channel in metadata (renders nothing, no crash)", () => {
    render(
      <ChannelIntroTurn
        content=""
        layoutWidth={720}
        metadata={{ source: "nexus" }}
        timestamp={0}
        role="assistant"
      />,
    );
    expect(document.querySelector('[data-testid="channel-intro"]')).toBeNull();
  });
});
