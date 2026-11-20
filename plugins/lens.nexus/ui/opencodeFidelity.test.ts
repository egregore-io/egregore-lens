import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract } from "./chatContract";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import type { NexusStreamRow } from "./sessionStreamStore";

// Input is produced by the actual paired Gateway mapper, Python observer and
// native append/reopen indexed-page test. No hand-written replacement wire.
it.skipIf(!process.env.NEXUS_MAPPER_PAGE)("renders the actual paired native page without losing channel or outcome", () => {
  const page = JSON.parse(fs.readFileSync(process.env.NEXUS_MAPPER_PAGE!, "utf8")) as { events: NexusStreamRow[] };
  const ctx = {
    backend: { invoke: vi.fn() },
    storage: { get: (_key: string, fallback: unknown) => fallback },
    events: { on: () => () => {} },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  try {
    ui.sessionStream.seed("paired", page.events, false);
    const rows = ui.sessionConversationRows("paired", "operator");
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(), mode: "session", target: "paired",
      operatorName: "operator", inFlight: false, onSubmit: async () => {}, rows,
    });
    const rendered = contract.core.transcript.rows;
    expect(rendered).toHaveLength(4);
    expect(rendered[0]).toMatchObject({ role: "user", content: "same intentional prompt" });
    expect(rendered[1]).toMatchObject({ content: "same content", renderKind: "provider_reasoning" });
    expect(rendered[2]).toMatchObject({ content: "same content" });
    expect(rendered[2]).not.toHaveProperty("renderKind", "provider_reasoning");
    expect(rendered[1].id).not.toBe(rendered[2].id);
    expect(rendered[3]).toMatchObject({ kind: "tool_call_group", calls: [{
      toolCallId: "native-call", status: "unknown", result: "partial bytes",
    }] });
    expect(rows[3].tool?.args).toBe(page.events[3].tool?.args);
    expect(JSON.parse(rows[3].tool!.args!)).toEqual({ command: "ls" });
    // Rehydration of the exact same occurrences cannot create extra messages.
    ui.sessionStream.seed("paired", page.events, false);
    expect(ui.sessionConversationRows("paired")).toHaveLength(4);
  } finally {
    ui.dispose();
  }
});
