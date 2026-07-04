// @vitest-environment jsdom
// Avatar contract for channel rows (Owner's approved wire look, 2026-07-04):
// agents = harness mark with the author's first letter superimposed (muted),
// tinted per harness; humans = plain initial; the operator's own rows keep the
// egregore sigil.
import { describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach } from "vitest";
import { ChannelMessageTurn } from "./channelMessage";

function renderTurn(overrides: {
  role?: "user" | "assistant";
  author?: Record<string, unknown>;
}) {
  return render(
    <ChannelMessageTurn
      content="hello"
      layoutWidth={720}
      metadata={{ author: overrides.author, source: "nexus" }}
      timestamp={1000}
      role={overrides.role ?? "assistant"}
    />,
  );
}

afterEach(cleanup);

describe("ChannelMessageTurn avatars", () => {
  it("agent rows superimpose the first letter on the harness mark", () => {
    renderTurn({
      author: { id: "s_liv", name: "liv", kind: "agent", harness: "claude" },
    });
    const avatar = document.querySelector(".nx-channel-avatar");
    expect(avatar).not.toBeNull();
    expect(avatar!.getAttribute("data-harness")).toBe("claude");
    // the harness mark is present…
    expect(avatar!.querySelector(".nx-logo")).not.toBeNull();
    // …with the author's first letter over it
    expect(avatar!.querySelector(".nx-channel-avatar-letter")?.textContent).toBe("L");
  });

  it("non-operator human rows get a plain initial (no mark)", () => {
    renderTurn({
      author: { id: "faye", name: "faye", kind: "human", harness: "human" },
    });
    const avatar = document.querySelector(".nx-channel-avatar");
    expect(avatar!.getAttribute("data-harness")).toBe("human");
    expect(avatar!.querySelector(".nx-logo")).toBeNull();
    expect(avatar!.querySelector(".nx-channel-avatar-letter")?.textContent).toBe("F");
  });

  it("the operator's own rows keep the egregore sigil", () => {
    renderTurn({
      role: "user",
      author: { id: "op", name: "Operator", kind: "human", harness: "human" },
    });
    const avatar = document.querySelector(".nx-channel-avatar");
    expect(avatar!.classList.contains("nx-channel-avatar-operator")).toBe(true);
    expect(avatar!.querySelector("img")).not.toBeNull();
  });

  it("unknown harness falls back to a plain initial, honestly untinted", () => {
    renderTurn({
      author: { id: "x", name: "mystery", kind: "agent", harness: "other" },
    });
    const avatar = document.querySelector(".nx-channel-avatar");
    expect(avatar!.getAttribute("data-harness")).toBe("other");
    expect(avatar!.querySelector(".nx-channel-avatar-letter")?.textContent).toBe("M");
  });

  it("still renders the row body", () => {
    renderTurn({
      author: { id: "s_liv", name: "liv", kind: "agent", harness: "claude" },
    });
    expect(screen.getByText("hello")).toBeTruthy();
  });
});
