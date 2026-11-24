// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import StreamdownMarkdown from "./StreamdownMarkdown";
import { AssistantMarkdown } from "./xmlRenderers";
import { ProviderReasoningTurn } from "./reasoningRenderers";
import { ChatTurn } from "../rows/ChatTurn";
import { collapseConsecutiveReasoning } from "../history/turnBuilder";
import type { ChatStreamRow } from "@/lib/types";

describe("incomplete markdown repair gating (affirmative settlement only)", () => {
  afterEach(() => {
    cleanup();
  });

  it("keeps incomplete-markdown repair enabled by default in StreamdownMarkdown and AssistantMarkdown", async () => {
    const html = renderToStaticMarkup(
      <StreamdownMarkdown content="Here is **unclosed bold" />,
    );
    expect(html).toContain("<strong>unclosed bold</strong>");

    const view = render(<AssistantMarkdown content="Wiki: **unclosed" />);
    await waitFor(() => {
      expect(view.container.querySelector("strong")).not.toBeNull();
    });
    expect(view.container.querySelector("strong")?.textContent).toBe("unclosed");
  });

  it("skips incomplete-markdown repair in static mode when parseIncompleteMarkdown is false", () => {
    const html = renderToStaticMarkup(
      <StreamdownMarkdown
        content="Here is **unclosed bold"
        mode="static"
        parseIncompleteMarkdown={false}
      />,
    );
    expect(html).not.toContain("<strong>");
    expect(html).toContain("Here is **unclosed bold");
  });

  it("renders genuinely unclosed markdown acceptably in static + repair-off mode", () => {
    const unclosedContent = [
      "Intro paragraph with **unclosed bold and `unclosed code",
      "",
      "```ts",
      "const answer = 42;",
    ].join("\n");

    const view = render(
      <StreamdownMarkdown
        content={unclosedContent}
        mode="static"
        parseIncompleteMarkdown={false}
      />,
    );

    expect(view.container.textContent).toContain("Intro paragraph");
    expect(view.container.textContent).toContain("unclosed bold");
    expect(view.container.textContent).toContain("unclosed code");
    expect(view.container.querySelector("pre code")).not.toBeNull();
    expect(view.container.textContent).toContain("const answer = 42;");
  });

  it("does not treat absence of streaming or native pact_validation alone as markdownSettled", async () => {
    const unattested = render(
      <ChatTurn
        role="assistant"
        content="Unattested **unclosed"
        timestamp={1}
      />,
    );
    await waitFor(() => {
      expect(unattested.container.querySelector("strong")).not.toBeNull();
    });
    expect(unattested.container.querySelector("strong")?.textContent).toBe(
      "unclosed",
    );
    unattested.unmount();

    const pactOnly = render(
      <ChatTurn
        role="assistant"
        content="PactOnly **unclosed"
        timestamp={2}
        metadata={{ pact_validation: "committed" }}
      />,
    );
    await waitFor(() => {
      expect(pactOnly.container.querySelector("strong")).not.toBeNull();
    });
    pactOnly.unmount();

    const settled = render(
      <ChatTurn
        role="assistant"
        content="Settled **unclosed"
        timestamp={3}
        metadata={{ markdownSettled: true }}
      />,
    );
    await waitFor(() => {
      expect(settled.container.querySelector("p")).not.toBeNull();
    });
    expect(settled.container.querySelector("strong")).toBeNull();
    expect(settled.container.textContent).toContain("Settled **unclosed");
    settled.unmount();

    const streamingOverride = render(
      <ChatTurn
        role="assistant"
        content="Streaming **unclosed"
        timestamp={4}
        streaming
        metadata={{ markdownSettled: true }}
      />,
    );
    await waitFor(() => {
      expect(streamingOverride.container.querySelector("strong")).not.toBeNull();
    });
    expect(streamingOverride.container.querySelector("strong")?.textContent).toBe(
      "unclosed",
    );
  });

  it("gates ProviderReasoningTurn repair on affirmative markdownSettled when expanded", async () => {
    const open = render(
      <ProviderReasoningTurn content="Thinking **unclosed" />,
    );
    fireEvent.click(open.container.querySelector("button")!);
    await waitFor(() => {
      expect(open.container.querySelector("strong")).not.toBeNull();
    });
    open.unmount();

    const settled = render(
      <ProviderReasoningTurn
        content="Thought **unclosed"
        metadata={{ markdownSettled: true }}
      />,
    );
    fireEvent.click(settled.container.querySelector("button")!);
    await waitFor(() => {
      expect(settled.container.querySelector("p")).not.toBeNull();
    });
    expect(settled.container.querySelector("strong")).toBeNull();
    expect(settled.container.textContent).toContain("Thought **unclosed");
  });

  it("clears markdownSettled on a mixed reasoning group without rewriting native pact_validation", () => {
    const rows: ChatStreamRow[] = [
      {
        id: "r1",
        kind: "message",
        role: "assistant",
        renderKind: "provider_reasoning",
        content: "First **open",
        timestamp: 1,
        metadata: { pact_validation: "pending" },
      },
      {
        id: "r2",
        kind: "message",
        role: "assistant",
        renderKind: "provider_reasoning",
        content: "Second settled",
        timestamp: 2,
        metadata: { pact_validation: "committed", markdownSettled: true },
      },
    ];
    const merged = collapseConsecutiveReasoning(rows);
    expect(merged).toHaveLength(1);
    const first = merged[0];
    expect(first?.kind).toBe("message");
    if (first?.kind === "message") {
      expect(first.metadata?.markdownSettled).toBe(false);
      // Native PACT metadata stays untouched.
      expect(first.metadata?.pact_validation).toBe("committed");
    }
  });
});
