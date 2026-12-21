// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildCodexTurns } from "@/ui/features/chat/history/turnBuilder";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { buildNexusChatContract } from "./chatContract";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";

const authority = { agentId: "a_integrator", sessionId: "s_integrator" };

function createUi() {
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:7777",
        recordingMode: "gateway",
      };
    }
    if (verb === "members") {
      return {
        members: [
          {
            name: "integrator",
            ...authority,
            agent: "claude",
            presence: "online",
          },
        ],
      };
    }
    if (verb === "threads") return { threads: [] };
    return {};
  });
  const chatPlane = createChatPlaneContract();
  const ctx = {
    backend: { invoke },
    events: { on: () => () => {} },
    storage: {
      get: (_key: string, fallback: unknown) => fallback,
      set: async () => {},
    },
    fail: vi.fn(),
    chatPlane,
  } as unknown as PluginContext;
  return { ui: new NexusUi(ctx), chatPlane };
}

function projectSessionMessageItems(
  ui: NexusUi,
  chatPlane: ReturnType<typeof createChatPlaneContract>,
) {
  const rows = ui.sessionConversationRows("integrator", "operator", authority);
  const contract = buildNexusChatContract({
    chatPlane,
    mode: "session",
    target: "integrator",
    operatorName: "operator",
    rows,
    inFlight: ui.turnActive("integrator", authority),
    onSubmit: async () => {},
  });
  const turns = buildCodexTurns({
    bootError: null,
    groupedStream: [...contract.core.transcript.rows],
    hasItems: contract.core.transcript.rows.length > 0,
    inFlight: ui.turnActive("integrator", authority),
    ready: true,
  });
  return turns
    .filter((turn) => turn.kind === "turn")
    .flatMap((turn) => turn.items)
    .filter((item) => item.kind === "message");
}

describe("Nexus affirmative exact-version settlement for Markdown parsing", () => {
  const disposers: Array<() => void> = [];

  afterEach(() => {
    cleanup();
    for (const dispose of disposers.splice(0)) dispose();
  });

  it.each(["text", "reasoning"] as const)(
    "keeps repair across mid-stream seed, equal-version refresh, append_text, and unqualified upsert until exact-version settle (%s)",
    async (kind) => {
      const { ui, chatPlane } = createUi();
      disposers.push(() => ui.dispose());
      await ui.store.refresh();
      const laneKey = ui.sessionLaneKey("integrator", authority);
      ui.sessionStream.bindRuntimeSession(laneKey, authority.sessionId);

      const rowId = `row-${kind}`;
      const channel = kind === "reasoning" ? ("reasoning" as const) : undefined;
      const midstreamRow = {
        id: rowId,
        messageId: rowId,
        role: "agent" as const,
        when: 1,
        text: "Midstream **open",
        sourceSeq: 10,
        ...(channel ? { channel } : {}),
      };

      const renderProjected = async (expectRepaired: boolean, expectedText: string) => {
        const items = projectSessionMessageItems(ui, chatPlane);
        expect(items).toHaveLength(1);
        const item = items[0]!;
        // Parser-mode metadata must never synthesize lens_ephemeral or flip streaming/actions.
        expect(item.item.metadata?.lens_ephemeral).toBeUndefined();
        expect(item.streaming).toBe(false);
        expect(item.item.metadata?.markdownSettled).toBe(
          expectRepaired ? undefined : true,
        );

        const view = render(
          <ChatTurn
            role={item.item.role}
            content={item.item.content}
            timestamp={item.item.timestamp}
            metadata={item.item.metadata}
            renderKind={item.item.renderKind}
            streaming={item.streaming}
          />,
        );
        if (kind === "reasoning") {
          fireEvent.click(view.container.querySelector("button")!);
        }
        if (expectRepaired) {
          await waitFor(() => {
            expect(view.container.querySelector("strong")).not.toBeNull();
          });
        } else {
          await waitFor(() => {
            expect(view.container.querySelector("p")).not.toBeNull();
          });
          expect(view.container.querySelector("strong")).toBeNull();
          expect(view.container.textContent).toContain(expectedText);
        }
        view.unmount();
      };

      // 1. Mid-stream observe_tail seed: row is NOT in openRowIds, but has no
      //    affirmative settle evidence -> must stay on existing repair path.
      ui.sessionStream.seed(laneKey, [midstreamRow], true);
      await renderProjected(true, "Midstream **open");

      // 2. Equal-version seed refresh of the still-unsettled row -> still repair ON.
      ui.sessionStream.seed(laneKey, [midstreamRow], true);
      await renderProjected(true, "Midstream **open");

      // 3. Live append_text -> repair ON.
      ui.sessionStream.apply({
        session: "integrator",
        laneKey,
        op: "append_text",
        rowId,
        delta: " more",
        sourceSeq: 11,
      });
      await renderProjected(true, "Midstream **open more");

      // 4. Equal-version seed refresh while open (startRevision = current revision,
      //    so changedDuringBootstrap is false) -> repair stays ON.
      ui.sessionStream.seed(
        laneKey,
        [{ ...midstreamRow, text: "Midstream **open more", sourceSeq: 11 }],
        true,
        ui.sessionStream.getSnapshot(laneKey).revision,
      );
      await renderProjected(true, "Midstream **open more");

      // 5. Bare unstamped settle (like _settle_terminal_rows) must NOT settle
      //    Markdown static mode.
      ui.sessionStream.apply({
        session: "integrator",
        laneKey,
        op: "settle",
        rowId,
      });
      await renderProjected(true, "Midstream **open more");

      // 5b. Combined accepted final redraw carrying exact-version attestation
      //     (ObserveReader TEXT_MESSAGE_END / REASONING_MESSAGE_END) -> static + repair OFF.
      ui.sessionStream.applyBatch([
        {
          session: "integrator",
          laneKey,
          op: "upsert",
          sourceSeq: 11,
          row: {
            ...midstreamRow,
            text: "Midstream **open more",
            sourceSeq: 11,
            settled: true,
          },
        },
        {
          session: "integrator",
          laneKey,
          op: "settle",
          rowId,
          sourceSeq: 11,
        },
      ]);
      await renderProjected(false, "Midstream **open more");

      // 6. Equal-version seed refresh AFTER settle preserves affirmative settlement.
      ui.sessionStream.seed(
        laneKey,
        [{ ...midstreamRow, text: "Midstream **open more", sourceSeq: 11 }],
        false,
        ui.sessionStream.getSnapshot(laneKey).revision,
      );
      await renderProjected(false, "Midstream **open more");

      // 7. Nonempty unqualified upsert advances row revision -> settlement cleared,
      //    returns to repair ON until a new attested final redraw arrives.
      ui.sessionStream.apply({
        session: "integrator",
        laneKey,
        op: "upsert",
        sourceSeq: 12,
        row: {
          ...midstreamRow,
          text: "Redrawn **unqualified",
          sourceSeq: 12,
        },
      });
      await renderProjected(true, "Redrawn **unqualified");

      // 7b. Rejected older redraw (even with settled:true) + unstamped settle
      //     must NOT settle the newer revision on screen.
      ui.sessionStream.applyBatch([
        {
          session: "integrator",
          laneKey,
          op: "upsert",
          sourceSeq: 11,
          row: {
            ...midstreamRow,
            text: "Old **terminal",
            sourceSeq: 11,
            settled: true,
          },
        },
        {
          session: "integrator",
          laneKey,
          op: "settle",
          rowId,
        },
      ]);
      await renderProjected(true, "Redrawn **unqualified");

      // 8. Combined accepted final redraw for the new revision -> static + repair OFF again.
      ui.sessionStream.applyBatch([
        {
          session: "integrator",
          laneKey,
          op: "upsert",
          sourceSeq: 12,
          row: {
            ...midstreamRow,
            text: "Redrawn **unqualified",
            sourceSeq: 12,
            settled: true,
          },
        },
        {
          session: "integrator",
          laneKey,
          op: "settle",
          rowId,
          sourceSeq: 12,
        },
      ]);
      await renderProjected(false, "Redrawn **unqualified");
    },
  );

  it.each(["text", "reasoning"] as const)(
    "honors affirmative settled:true on observe_tail seed and clears it on newer live appends (%s)",
    async (kind) => {
      const { ui, chatPlane } = createUi();
      disposers.push(() => ui.dispose());
      await ui.store.refresh();
      const laneKey = ui.sessionLaneKey("integrator", authority);
      ui.sessionStream.bindRuntimeSession(laneKey, authority.sessionId);

      const rowId = `warm-${kind}`;
      const channel = kind === "reasoning" ? ("reasoning" as const) : undefined;
      const settledRow = {
        id: rowId,
        messageId: rowId,
        role: "agent" as const,
        when: 1,
        text: "Settled **literal",
        sourceSeq: 20,
        settled: true,
        ...(channel ? { channel } : {}),
      };

      // Warm observe_tail snapshot affirmatively attests this row is settled.
      ui.sessionStream.seed(laneKey, [settledRow], false);
      let items = projectSessionMessageItems(ui, chatPlane);
      expect(items).toHaveLength(1);
      expect(items[0]!.item.metadata?.markdownSettled).toBe(true);

      // A newer live append clears exact-version settlement immediately.
      ui.sessionStream.apply({
        session: "integrator",
        laneKey,
        op: "append_text",
        rowId,
        delta: " more",
        sourceSeq: 21,
      });
      items = projectSessionMessageItems(ui, chatPlane);
      expect(items[0]!.item.metadata?.markdownSettled).toBeUndefined();

      // A stale seed with settled:true for an older sourceSeq cannot override
      // the live open row or mark it settled.
      ui.sessionStream.seed(
        laneKey,
        [settledRow],
        true,
        ui.sessionStream.getSnapshot(laneKey).revision,
      );
      items = projectSessionMessageItems(ui, chatPlane);
      expect(items[0]!.item.content).toBe("Settled **literal more");
      expect(items[0]!.item.metadata?.markdownSettled).toBeUndefined();

      // Combined accepted final redraw for the newer revision restores static mode.
      ui.sessionStream.applyBatch([
        {
          session: "integrator",
          laneKey,
          op: "upsert",
          sourceSeq: 21,
          row: {
            ...settledRow,
            text: "Settled **literal more",
            sourceSeq: 21,
            settled: true,
          },
        },
        {
          session: "integrator",
          laneKey,
          op: "settle",
          rowId,
          sourceSeq: 21,
        },
      ]);
      items = projectSessionMessageItems(ui, chatPlane);
      expect(items[0]!.item.metadata?.markdownSettled).toBe(true);
    },
  );
});
