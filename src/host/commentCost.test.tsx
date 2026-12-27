// @vitest-environment jsdom
// What one comment with its answer costs, from the click to the answer on the screen: the panel, the margin and the owner
// bar of a file with many discussions, the host, and a whole local Nexus that counts.
import { appendFileSync } from "node:fs";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useCommentThreads } from "@/ui/features/comments/useCommentThreads";
import { useFileComments } from "@/ui/features/comments/useFileComments";
import { useFileOwnership } from "@/ui/features/comments/useFileOwnership";
import { closeDesks, desk, IGOR, later } from "./__tests__/desk";

afterEach(closeDesks);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

it("costs the same few requests with 27 discussions as with one, hardly asks who is there and asks Python nothing", async () => {
  const { nexus, python, file, start, connected } = await desk();
  const host = start();
  await connected(host);
  const port = createRuntimeCommentsPort(host.comments);
  const target = { linkId: "igor", label: "Igor", state: "online", direct: { providerId: "lens.nexus", gatewayUrl: nexus.url, agentId: IGOR, node: null },
    recipient: { projectId: "", kind: "direct-agent:lens.nexus", source: nexus.url, targetId: JSON.stringify([IGOR, null]) } };
  let sent = 0;
  const delivery = { targets: [], rosterTargets: [target], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null,
    send: async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m_x" + ++sent }) } as never;
  const at = (line: number) => ({ kind: "file" as const, path: file, placement: { startLine: line, endLine: line, block: "paragraph" as const, anchor: "Line " + line } });
  const margin = renderHook(() => {
    const comments = useFileComments(port, file);
    return { comments, owner: useFileOwnership({ port, path: file, marks: comments.marks, delivery: null, lastSent: comments.lastSent }) };
  });
  const panel = renderHook(() => useCommentThreads(port, at(40)));
  const ticket = renderHook(() => useCommentThreads(port, { kind: "task", taskId: "ticket" } as never));
  later(() => { margin.unmount(); panel.unmount(); ticket.unmount(); });

  async function round(what: string, comments: () => typeof panel.result.current, answered: () => boolean) {
    await act(() => sleep(1500));
    nexus.reset();
    python.calls.length = 0;
    const began = performance.now();
    await act(() => comments().startThread("@Igor Say yes", { delivery, typed: "@Igor Say yes" }));
    await act(() => sleep(1500));
    const thread = nexus.rows("comment_threads").at(-1)!;
    const file = thread.subject_kind === "file";
    const address = "TH-" + thread.ref_number;
    nexus.reply(IGOR, JSON.stringify({ type: "message-thread", source: file ? "file-reader" : "action-board",
      payload: { id: (file ? "" : "T-1/") + address, type: thread.subject_kind, address: address + ":001", content: "yes" } }));
    await waitFor(() => { if (!answered()) throw new Error("No answer yet"); }, { timeout: 8000 });
    const ms = Math.round(performance.now() - began - 1500);
    await act(() => sleep(1500));
    const count = (method: string) => nexus.calls.filter(call => call.method === method).length;
    const cost = { what, plugin: count("plugin.mcp.call_tool"), identity: count("local.operator.token"), all: nexus.calls.length, http: nexus.http.length,
      python: python.calls.filter(name => !name.startsWith("logs.")).length, ms };
    if (process.env.MEASURE) appendFileSync(process.env.MEASURE, JSON.stringify(cost) + "\n");
    return cost;
  }
  const inFile = () => margin.result.current.comments.marks.at(-1)?.latest?.body === "yes" && margin.result.current.comments.marks.length === nexus.rows("comment_threads").length;
  const first = await round("file, no other discussion", () => panel.result.current, inFile);
  for (let line = 1; line <= 26; line++) await port.appendComment((await port.openThread(at(line))).id, "Earlier " + line);
  const full = await round("file, 27 others", () => panel.result.current, () => margin.result.current.comments.marks.filter(({ latest }) => latest?.body === "yes").length === 2);
  const onTicket = await round("ticket", () => ticket.result.current, () => ticket.result.current.state.threads[0]?.entries.at(-1)?.body === "yes");
  for (const cost of [first, full, onTicket]) expect(cost).toMatchObject({ identity: expect.toSatisfy((asked: number) => asked === 0), python: 0 });
  expect(full.plugin).toBeLessThanOrEqual(first.plugin + 2);
  // Kept, addressed, noted as sent, the answer filed under it and how far the answers are read: each a write with its look before.
  expect(full.plugin).toBeLessThanOrEqual(16);
  expect(onTicket.plugin).toBeLessThanOrEqual(16);
}, 60_000);
