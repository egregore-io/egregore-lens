// @vitest-environment jsdom
import { writeFileSync } from "node:fs";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { SESSION_STREAM_ROW_LIMIT } from "./sessionStreamStore";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const seconds = Number(process.env.LENS_HISTORY_SOAK_SECONDS ?? 0);
if (!Number.isFinite(seconds) || seconds < 0) throw new Error("Invalid LENS_HISTORY_SOAK_SECONDS");
const gateway = "http://127.0.0.1:4100";
const agentId = "a_s_2222222200025865b5f9a91c2944b4f4";
const sessionId = "s_01234567000362983e6b3eff47989095";
const target = "planner";
const lane = { agentId, sessionId, gatewayUrl: gateway };
const root = "soak-recording";

function hook(revision: number, when: number) {
  const input = revision % 2 === 1;
  const id = `nexus-hook:v1:${root}:${revision}:0`;
  const text = `${input ? "Question" : "Answer"} number ${revision}.`;
  const document = { kind: input ? "user_input" : "text", data: { text, itemId: id } };
  return {
    id, occurrenceId: id, role: "evidence", when, text: "",
    evidence: {
      binding: { gateway, agentId, sessionId }, recordingId: root,
      nativeVersion: { fileIdentity: root, branchId: "main", revision },
      kind: document.kind, label: "saved",
      entry: { revision, ordinal: 0, branch_id: "main", record: {
        schema: "nexus.recording.hook.v1", record_id: id, ts_ns: when * 1_000_000,
        payload: { event: { document } },
      } },
    },
  };
}

function simulatedGateway() {
  const start = Date.now() - 320_000;
  const saved = Array.from({ length: 320 }, (_, i) => hook(i + 1, start + i * 1000));
  let lastRead = 0;
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const invoke = async (verb: string, args: Record<string, unknown> = {}) => {
    switch (verb) {
      case "status": return { configured: true, connected: true, writeAuthenticated: true, recordingMode: "gateway",
        gatewayUrl: gateway, localOperatorName: "Supervisor", localOperatorProject: "default" };
      case "members": return { members: [{ ...lane, name: target, agent: "codex", presence: "online" }] };
      case "threads": return { threads: [] };
      case "runtimes": return { runtimes: [] };
      case "observe_tail": return { events: [], live: true, turnActive: false };
      case "queue_snapshot": return { sessionId, commands: [] };
      case "submission_recovery": return { sessionId, entries: [], dismissed: [] };
      case "session_transcript": {
        lastRead = performance.now();
        const after = args.direction === "after";
        const anchor = args.anchorRowId ? Number(String(args.anchorRowId).slice("cursor-".length)) : saved.length + 1;
        const limit = Number(args.limit ?? 40);
        const end = after ? Math.min(saved.length, anchor + limit) : anchor - 1;
        const start = after ? anchor : Math.max(0, end - limit);
        return {
          mode: after ? "append" : "replace", events: saved.slice(start, end),
          has_before: start > 0, has_after: end < saved.length, head: { root_id: root, revision: saved.length },
          cursors: {
            before: start > 0 ? { row_id: `cursor-${start + 1}`, seq: start + 1 } : null,
            after: { row_id: `cursor-${end}`, seq: end },
          },
        };
      }
      default: return {};
    }
  };
  const ui = new NexusUi({
    backend: { invoke },
    events: { on(name: string, listener: (payload: unknown) => void) {
      const set = listeners.get(name) ?? new Set();
      listeners.set(name, set);
      set.add(listener);
      return () => set.delete(listener);
    } },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext);
  return { saved, ui, readAt: () => lastRead, turn(count: number) {
    const now = Math.max(Date.now(), saved[saved.length - 1].when + 2 * count);
    for (let i = count - 1; i >= 0; i--) {
      saved.push(hook(saved.length + 1, now - 2 * i - 1), hook(saved.length + 2, now - 2 * i));
    }
    for (const listener of listeners.get("session-stream") ?? []) {
      listener({ session: target, gateway, agentId, runtimeSessionId: sessionId, op: "transcript_updated", latestSeq: saved.length });
    }
  } };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("keeps the rendered conversation at the latest saved turn beyond the history window", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        const entry = {
          target,
          contentRect: new DOMRect(0, 0, 800, 800),
          borderBoxSize: [{ inlineSize: 800, blockSize: 800 }],
          contentBoxSize: [{ inlineSize: 800, blockSize: 800 }],
        } as unknown as ResizeObserverEntry;
        queueMicrotask(() => this.callback([entry], this as unknown as ResizeObserver));
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const origRect = HTMLElement.prototype.getBoundingClientRect;
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList?.contains("lens-copilot__messages")) {
      return new DOMRect(0, 0, 800, 800);
    }
    if (this.classList?.contains("lens-copilot__virtual-row")) {
      return new DOMRect(0, 0, 800, 80);
    }
    return origRect.call(this);
  });
  const clientHeightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList?.contains("lens-copilot__messages") ? 800 : 80;
  });
  const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this.classList?.contains("lens-copilot__messages")) {
      const col = this.querySelector<HTMLElement>(".lens-copilot__column");
      const parsed = col ? parseFloat(col.style.blockSize || "") : NaN;
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 800;
    }
    return 80;
  });
  const scrollTopMap = new WeakMap<HTMLElement, number>();
  const origScrollTopDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList?.contains("lens-copilot__messages")) {
        return scrollTopMap.get(this) ?? 0;
      }
      return origScrollTopDesc?.get ? origScrollTopDesc.get.call(this) : 0;
    },
    set(this: HTMLElement, value: number) {
      if (this.classList?.contains("lens-copilot__messages")) {
        const prev = scrollTopMap.get(this) ?? 0;
        scrollTopMap.set(this, value);
        if (value !== prev) {
          this.dispatchEvent(new Event("scroll"));
        }
        return;
      }
      origScrollTopDesc?.set?.call(this, value);
    },
  });
  const { saved, ui, turn, readAt } = simulatedGateway();
  try {
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const { container } = render(<Conversation active params={{ ...lane, mode: "session", target }} updateParams={() => {}} />);
    const key = ui.sessionLaneKey(target, lane);
    async function verify() {
      const latest = saved.slice(-2).map(row => row.evidence.entry.record.payload.event.document.data.text);
      await waitFor(() => {
        const text = container.querySelector(".lens-copilot__messages")?.textContent ?? "";
        const rendered = text.match(/(?:Question|Answer) number \d+\./g) ?? [];
        expect(rendered.slice(-2)).toEqual(latest);
        expect(rendered).toEqual(saved.slice(-rendered.length).map(row =>
          row.evidence.entry.record.payload.event.document.data.text));
        for (const line of latest) expect(rendered.filter(item => item === line)).toHaveLength(1);
      }, { timeout: 5000, onTimeout: error => error });
      expect(ui.sessionStream.getSnapshot(key).rows.size).toBeLessThanOrEqual(SESSION_STREAM_ROW_LIMIT);
    }
    await verify();
    const started = performance.now();
    const initialRows = saved.length;
    const deadline = started + seconds * 1000;
    let turns = 0;
    do {
      const delay = Math.min(10_000, deadline - performance.now());
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      // Catch up on four bursts, then follow individual turns after front trimming.
      const pushed = performance.now();
      act(() => turn(turns < 4 ? 35 : 1));
      await verify();
      expect(readAt() - pushed).toBeGreaterThanOrEqual(0);
      expect(readAt() - pushed).toBeLessThanOrEqual(2000);
      turns++;
    } while (turns < 5 || performance.now() < deadline);
    const report = {
      turns: (saved.length - initialRows) / 2,
      durationSeconds: Math.floor((performance.now() - started) / 1000),
      differences: 0,
    };
    if (process.env.LENS_HISTORY_REPORT) writeFileSync(process.env.LENS_HISTORY_REPORT, JSON.stringify(report));
  } finally {
    rectSpy.mockRestore();
    clientHeightSpy.mockRestore();
    scrollHeightSpy.mockRestore();
    if (origScrollTopDesc) {
      Object.defineProperty(HTMLElement.prototype, "scrollTop", origScrollTopDesc);
    } else {
      delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop;
    }
    cleanup();
    ui.dispose();
  }
}, seconds * 1000 + 30_000);
