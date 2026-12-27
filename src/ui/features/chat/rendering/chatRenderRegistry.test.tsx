// @vitest-environment jsdom
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { render, screen, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import {
  chatRendererRegistryForHotData,
  estimateSpecialChatRenderHeight,
  getSpecialChatRowRenderer,
  isSpecialChatRenderKind,
  registerChatRowRenderer,
} from "./chatRenderRegistry";
import type { SpecialChatRowRendererProps } from "./chatRenderTypes";

const REPO_ROOT = process.cwd();

function PluginRow({ content }: SpecialChatRowRendererProps) {
  return <div data-testid="plugin-row">{content}</div>;
}

function ReplacementPluginRow({ content }: SpecialChatRowRendererProps) {
  return <div data-testid="replacement-plugin-row">{content}</div>;
}

describe("chat render registry contract", () => {
  afterEach(() => {
    cleanup();
  });

  it("registers, replaces, and unregisters plugin renderers without duplicates", () => {
    const kind = "plugin_contract_row";
    const unregisterOriginal = registerChatRowRenderer(kind, PluginRow);
    expect(isSpecialChatRenderKind(kind)).toBe(true);
    expect(
      getSpecialChatRowRenderer({
        content: "plugin content",
        renderKind: kind,
        role: "assistant",
      }),
    ).toBe(PluginRow);

    const unregisterReplacement = registerChatRowRenderer(
      kind,
      ReplacementPluginRow,
    );
    expect(
      getSpecialChatRowRenderer({
        content: "plugin content",
        renderKind: kind,
        role: "assistant",
      }),
    ).toBe(ReplacementPluginRow);

    unregisterOriginal();
    expect(
      getSpecialChatRowRenderer({
        content: "plugin content",
        renderKind: kind,
        role: "assistant",
      }),
    ).toBe(ReplacementPluginRow);

    unregisterReplacement();
    expect(isSpecialChatRenderKind(kind)).toBe(false);
  });

  it("retains plugin renderers across a Vite hot-module replacement", () => {
    const hotData = {};
    const beforeReplacement = chatRendererRegistryForHotData(hotData);
    beforeReplacement.set("nexus_signal", PluginRow);

    const afterReplacement = chatRendererRegistryForHotData(hotData);

    expect(afterReplacement).toBe(beforeReplacement);
    expect(afterReplacement.get("nexus_signal")).toBe(PluginRow);
  });

  it("rejects plugin registration for every built-in render kind", () => {
    for (const kind of [
      "assistant_message",
      "internal_thought",
      "notification",
      "peer_ingress",
      "peer_thought",
      "provider_reasoning",
      "provider_reasoning_opaque",
      "tool_request",
      "tool_response",
      "tool_summary",
      "unknown_xml",
      "user_message",
      "worker_context_copy",
    ]) {
      expect(() => registerChatRowRenderer(kind, PluginRow)).toThrow(
        /built-in and cannot be registered/,
      );
    }
    expect(isSpecialChatRenderKind("internal_thought")).toBe(true);
  });

  it("renders an unknown renderKind through the default message path", () => {
    render(
      <ChatTurn
        content="visible fallback content"
        renderKind="not-registered"
        role="assistant"
        timestamp={1}
      />,
    );

    expect(screen.getByText("visible fallback content")).toBeTruthy();
    expect(screen.queryByTestId("plugin-row")).toBeNull();
  });

  it("returns null estimates for registered plugin rows and keeps virtual rows live-measured", () => {
    const unregister = registerChatRowRenderer("plugin_height_row", PluginRow);
    try {
      expect(
        estimateSpecialChatRenderHeight(
          {
            content: "plugin content",
            renderKind: "plugin_height_row",
            role: "assistant",
          },
          720,
          24,
          () => 99,
        ),
      ).toBeNull();
    } finally {
      unregister();
    }

    const messageViewSource = readFileSync(
      path.join(
        REPO_ROOT,
        "src/ui/features/chat/lens-copilot/components/LensMessageView.tsx",
      ),
      "utf8",
    );
    expect(messageViewSource).toContain(
      "entry.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height",
    );
    expect(messageViewSource).toContain("ref={virtualizer.measureElement}");
  });

  it("keeps plugin render-kind literals out of core src", () => {
    const pluginKinds = [
      ["channel", "message"].join("_"),
      ["channel", "intro"].join("_"),
    ];
    const srcFiles = walk(path.join(REPO_ROOT, "src"));

    for (const file of srcFiles) {
      const source = readFileSync(file, "utf8");
      for (const kind of pluginKinds) {
        expect(source.includes(kind), `${file} includes ${kind}`).toBe(false);
      }
    }
  });
});

function walk(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    const next = path.join(root, entry);
    const stat = statSync(next);
    if (stat.isDirectory()) out.push(...walk(next));
    else if (/\.(ts|tsx)$/.test(next)) out.push(next);
  }
  return out;
}
