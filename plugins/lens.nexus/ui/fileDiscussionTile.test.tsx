// @vitest-environment jsdom
// file-reader comments (C39 `message-thread`, source `file-reader`,
// payload type `file` or `file_mark`, id `TH-<n>`) stay out of the agent's
// session transcript and render cleanly in the top-of-chat LaneInbox (approved
// mock-up revision 2), opening the file in the right-rail Files viewer at `TH-<n>`.
// Direct DM / fallback views unwrap cleanly into DiscussionTile too so raw
// JSON never leaks.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { getSpecialChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { listItemRowProof, quoteFromRow } from "@/ui/features/chat/quotes/chatQuotes";
import { buildNexusChatContract } from "./chatContract";
import plugin from "./index";
import { inboxPlace, rowInboxItems, type InboxItem, type InboxReads } from "./laneInbox";
import { LaneInbox, useLaneInboxState } from "./LaneInbox";
import type { PluginContext } from "./plugin-api";
import type { ConversationMode } from "./runtime";

const openChatFileInRailMock = vi.fn((..._args: unknown[]) => true);

vi.mock("@/ui/workbench/routing/openChatFile", () => ({
  openChatFileInRail: (...args: unknown[]) => openChatFileInRailMock(...args),
}));

vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: vi.fn(),
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn(async () => ({ groups: [] })) }),
}));

function fakeCtx(): PluginContext {
  const kv = new Map<string, unknown>();
  return {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    surfaces: { bind: vi.fn() },
    rail: { bind: vi.fn() },
    commands: { bind: vi.fn() },
    projectIntegrations: { bind: vi.fn() },
    nav: { openSurface: vi.fn() },
    plugins: { bind: vi.fn(async () => {}) },
    backend: { invoke: vi.fn(async () => ({})) },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T,>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: { on: vi.fn(() => vi.fn()) },
    terminal: { open: vi.fn(), registerProvider: vi.fn(() => vi.fn()) },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
}

const CONSTITUTION_PATH = "/home/localuser/Projects/egregore/records/2026-12-07-project-constitution.md";
const PDF_PATH = "/home/localuser/Projects/egregore/docs/architecture.pdf";

const fileEnvelope = JSON.stringify({
  type: "message-thread",
  source: "file-reader",
  payload: {
    id: "TH-398",
    type: "file",
    seq: 0,
    at: `${CONSTITUTION_PATH}:42-48`,
    content: "Tighten the **escalation** rule so reviews stay on the ticket.",
    reply: 'python3 -I /opt/lens_thread.py --home /data/lens reply TH-398 "<your reply>"',
    history: "python3 -I /opt/lens_thread.py --home /data/lens history TH-398",
  },
});

const driftedEnvelope = JSON.stringify({
  type: "message-thread",
  source: "file-reader",
  payload: {
    id: "TH-401",
    type: "file",
    seq: 1,
    at: `${CONSTITUTION_PATH}:12 (drifted)`,
    content: "Still needs a line check after rebase.",
    history: "python3 -I /opt/lens_thread.py --home /data/lens history TH-401",
  },
});

const fileMarkEnvelope = JSON.stringify({
  type: "message-thread",
  source: "file-reader",
  payload: {
    id: "TH-412",
    type: "file_mark",
    seq: 0,
    at: `${PDF_PATH} · v1 · p2 · mark 3`,
    content: "Clarify the **queue** boundary on page 2.",
  },
});

const legacyFileEnvelope = JSON.stringify({
  type: "message-thread",
  source: "file-reader",
  payload: {
    id: "TH-420",
    type: "file",
    seq: 0,
    path: CONSTITUTION_PATH,
    start_line: 10,
    end_line: 14,
    drifted: true,
    content: "Legacy location payload.",
  },
});

const trailingFileHeader = JSON.stringify({
  type: "message-thread",
  source: "file-reader",
  payload: {
    id: "TH-398",
    type: "file",
    at: `${CONSTITUTION_PATH}:42-48`,
  },
});

function transcriptRow(mode: ConversationMode, body: string, mine: boolean) {
  const chat = buildNexusChatContract({
    mode,
    target: "coordinator",
    chatPlane: createChatPlaneContract(),
    operatorName: "Principal",
    rows: [
      {
        key: "r1",
        body,
        mine,
        sessionId: "s_coordinator",
        author: mine ? "Principal" : "coordinator",
        authorKind: mine ? "human" : "claude",
        when: 1,
      },
    ],
    inFlight: false,
    onSubmit: async () => {},
  });
  const row = chat.core.transcript.rows.find((candidate) => candidate.id === "r1");
  if (row?.kind !== "message") throw new Error("Expected a message");
  return row;
}

function InboxHarness({
  items,
  onOpen,
}: {
  items: readonly InboxItem[];
  onOpen(item: InboxItem): void;
}) {
  const { state, setState } = useLaneInboxState();
  const reads: InboxReads = {
    since: 0,
    anchor: null,
    read: new Set<string>(),
    dismissed: new Set<string>(),
  };
  return (
    <div style={{ position: "relative", width: 720, height: 600 }}>
      <LaneInbox
        owner="coordinator"
        items={items}
        reads={reads}
        state={state}
        setState={setState}
        onRead={() => {}}
        onDismiss={() => {}}
        onReply={() => {}}
        onOpen={onOpen}
        onOpenLane={() => {}}
      />
    </div>
  );
}

beforeEach(() => {
  openChatFileInRailMock.mockClear();
});

afterEach(() => {
  cleanup();
  plugin.deactivate?.();
});

describe("File-reader comment messages", () => {
  it("keeps file-reader comments out of the session transcript and renders them in LaneInbox with file:line badge, clean detail, and Open <file>", async () => {
    const body = `<nexus from="Principal" kind="human" scope="dm" id="m_fc1">${fileEnvelope}</nexus>`;
    const row = {
      key: "r1",
      body,
      mine: true,
      sessionId: "s_coordinator",
      author: "Principal",
      authorKind: "human",
      when: 1000,
    };

    const [item] = rowInboxItems(row);
    expect(item).toMatchObject({
      from: "Principal",
      body: "Tighten the **escalation** rule so reviews stay on the ticket.",
      discussion: {
        fileKind: "file",
        threadRef: "TH-398",
        filePath: CONSTITUTION_PATH,
        fileName: "2026-12-07-project-constitution.md",
        lines: "42-48",
      },
    });
    expect(inboxPlace(item!)).toEqual({
      kind: "file",
      label: "2026-12-07-project-constitution.md:42-48",
      title: `${CONSTITUTION_PATH}:42-48 · TH-398`,
    });

    // Session transcript stays clean (no inline JSON or card clutter).
    const chat = buildNexusChatContract({
      mode: "session",
      target: "coordinator",
      chatPlane: createChatPlaneContract(),
      operatorName: "Principal",
      rows: [row],
      inFlight: false,
      onSubmit: async () => {},
    });
    expect(chat.core.transcript.rows).toEqual([]);

    // Render inside LaneInbox (top-of-chat Inbox affordance).
    const onOpen = vi.fn();
    render(<InboxHarness items={[item!]} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: /^Inbox/i }));

    const panel = await screen.findByTestId("nexus-inbox-panel");
    expect(panel.textContent).toContain("2026-12-07-project-constitution.md:42-48");
    expect(panel.textContent).toContain("File comment · 2026-12-07-project-constitution.md:42-48 · TH-398");
    expect(panel.textContent).not.toMatch(/message-thread|file-reader|lens_thread|<your reply>/);

    const openBtn = screen.getByRole("button", {
      name: "Open 2026-12-07-project-constitution.md",
    });
    fireEvent.click(openBtn);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(item);
  });

  it("renders drifted file comments and PDF file_mark comments cleanly in LaneInbox", async () => {
    const driftedRow = {
      key: "r_drift",
      body: `<nexus from="Principal" kind="human" scope="dm" id="m_drift">${driftedEnvelope}</nexus>`,
      mine: true,
      sessionId: "s_coordinator",
      author: "Principal",
      authorKind: "human",
      when: 2000,
    };
    const markRow = {
      key: "r_mark",
      body: `<nexus from="Principal" kind="human" scope="dm" id="m_mark">${fileMarkEnvelope}</nexus>`,
      mine: true,
      sessionId: "s_coordinator",
      author: "Principal",
      authorKind: "human",
      when: 3000,
    };
    const [driftedItem] = rowInboxItems(driftedRow);
    const [markItem] = rowInboxItems(markRow);

    expect(driftedItem?.discussion).toMatchObject({
      fileKind: "file",
      threadRef: "TH-401",
      lines: "12",
      drifted: true,
    });
    expect(markItem?.discussion).toMatchObject({
      fileKind: "file_mark",
      threadRef: "TH-412",
      filePath: PDF_PATH,
      fileName: "architecture.pdf",
      markLabel: "p2 · mark 3",
    });

    render(<InboxHarness items={[driftedItem!, markItem!]} onOpen={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /^Inbox/i }));
    const panel = await screen.findByTestId("nexus-inbox-panel");
    expect(panel.textContent).toContain("architecture.pdf · p2 · mark 3");
    expect(panel.textContent).toContain("drifted");
    expect(panel.textContent).toContain("Open architecture.pdf");
  });

  it.each([
    ["dm", fileEnvelope, true],
    ["thread", fileEnvelope, false],
    ["dm", trailingFileHeader + "\nTighten the **escalation** rule so reviews stay on the ticket.", false],
    ["dm", legacyFileEnvelope, false],
  ] as const)(
    "unwraps file-reader comments cleanly in direct %s fallback and opens the file at TH-<n>",
    async (mode, body, mine) => {
      const ctx = fakeCtx();
      plugin.activate(ctx);
      const row = transcriptRow(mode, body, mine);
      const Renderer = getSpecialChatRowRenderer(row);
      if (!Renderer) throw new Error("Expected an active tile renderer");
      const { container } = render(<Renderer {...row} />);
      const head = container.querySelector(".nx-signal-tile .nx-signal-head");
      expect(head?.querySelector(".nx-signal-glyph")?.textContent).toBe("⬡");
      expect(head?.querySelector(".nx-signal-chan")?.textContent).toContain("comment");
      expect(container.textContent).not.toMatch(/message-thread|file-reader|lens_thread|<your reply>/);

      const expectedThread = body === legacyFileEnvelope ? "TH-420" : "TH-398";
      const openButton = head?.querySelector<HTMLButtonElement>(".nx-signal-tag button");
      expect(openButton).not.toBeNull();
      fireEvent.click(openButton!);
      expect(openChatFileInRailMock).toHaveBeenCalledExactlyOnceWith(CONSTITUTION_PATH, {
        commentThreadRef: expectedThread,
      });
    },
  );

  it("quotes file comments from their TH-<n> thread and excludes them from listItemRowProof", () => {
    plugin.activate(fakeCtx());
    const row = transcriptRow("dm", fileEnvelope, false);
    expect(row.metadata).toMatchObject({
      fileDiscussion: {
        fileKind: "file",
        threadRef: "TH-398",
        filePath: CONSTITUTION_PATH,
        fileName: "2026-12-07-project-constitution.md",
        lines: "42-48",
        sender: "coordinator",
      },
    });
    expect(row.metadata).not.toHaveProperty("taskDiscussion");
    expect(row.metadata).not.toHaveProperty("decisionDiscussion");
    expect(listItemRowProof(row)).toBeNull();
    expect(quoteFromRow(row, { text: "Tighten the escalation rule" })).toMatchObject({
      author: "coordinator",
      where: { kind: "comment-thread", id: "TH-398" },
    });
  });

  it.each([
    "{bad json",
    trailingFileHeader,
    fileEnvelope + "\nunrelated",
    "prose " + fileEnvelope,
    // Cross-source / cross-type mismatches must fail closed:
    fileEnvelope.replace('"source":"file-reader"', '"source":"action-board"'),
    fileEnvelope.replace('"type":"file"', '"type":"task"'),
    fileEnvelope.replace('"type":"file"', '"type":"decision"'),
    fileEnvelope.replace('"TH-398"', '"T-12/TH-398"'),
    fileEnvelope.replace('"TH-398"', '"TH-0"'),
    fileEnvelope.replace('"seq":0', '"seq":-1'),
    fileEnvelope.replace('"seq":0', '"seq":0,"extra":1'),
    legacyFileEnvelope.replace('"start_line":10', '"start_line":0'),
    legacyFileEnvelope.replace('"drifted":true', '"drifted":"yes"'),
  ])("leaves malformed or mismatched file-reader messages as plain text", (body) => {
    const row = transcriptRow("session", body, true);
    expect(row.content).toBe(body);
    expect(row.renderKind).toBeUndefined();
  });
});
