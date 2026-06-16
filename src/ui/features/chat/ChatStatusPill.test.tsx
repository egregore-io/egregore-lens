import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatStatusPill, computeChatStatus } from "./ChatStatusPill";

describe("computeChatStatus", () => {
  it("prioritizes Error > Stalled > Processing > Ready > Booting", () => {
    expect(
      computeChatStatus({ bootError: "x", stalled: true, inFlight: true, ready: true }),
    ).toEqual({ status: "Error", tone: "danger" });
    expect(
      computeChatStatus({ bootError: null, stalled: true, inFlight: true, ready: true }),
    ).toEqual({ status: "Stalled", tone: "warn" });
    expect(
      computeChatStatus({ bootError: null, stalled: false, inFlight: true, ready: true }),
    ).toEqual({ status: "Processing", tone: "busy" });
    expect(
      computeChatStatus({ bootError: null, stalled: false, inFlight: false, ready: true }),
    ).toEqual({ status: "Ready", tone: "ready" });
    expect(
      computeChatStatus({ bootError: null, stalled: false, inFlight: false, ready: false }),
    ).toEqual({ status: "Booting…", tone: "idle" });
  });
});

describe("ChatStatusPill render (real markup via react-dom/server)", () => {
  it("renders the amber Stalled dot, no spinner, even while inFlight", () => {
    const html = renderToStaticMarkup(
      <ChatStatusPill status="Stalled" tone="warn" inFlight stalled />,
    );
    expect(html).toContain(">Stalled<");
    expect(html).toContain('data-tone="warn"');
    expect(html).toContain("lens-chat-shell-status-dot");
    expect(html).not.toContain("lens-chat-shell-status-spinner");
  });

  it("renders the spinner while processing (inFlight, not stalled)", () => {
    const html = renderToStaticMarkup(
      <ChatStatusPill status="Processing" tone="busy" inFlight stalled={false} />,
    );
    expect(html).toContain(">Processing<");
    expect(html).toContain("lens-chat-shell-status-spinner");
  });

  it("renders the ready dot when idle", () => {
    const html = renderToStaticMarkup(
      <ChatStatusPill status="Ready" tone="ready" inFlight={false} stalled={false} />,
    );
    expect(html).toContain(">Ready<");
    expect(html).toContain('data-tone="ready"');
  });
});
