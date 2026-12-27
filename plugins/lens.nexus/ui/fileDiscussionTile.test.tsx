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
import { LaneInbox, useLaneInboxState } from "./LaneInboxPanel";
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

const fileSent = `Principal, on ${CONSTITUTION_PATH}:42-48 (TH-398):\n"Tighten the **escalation** rule"\nReply here. More: lens thread history TH-398`;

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
  it("keeps file-reader comments out of the session transcript and renders them in LaneInbox by the name of the file only, with Open <file>", async () => {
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
      body: "Commented on 2026-12-07-project-constitution.md",
      discussion: { fileKind: "file", threadRef: "TH-398", filePath: CONSTITUTION_PATH },
    });
    expect(inboxPlace(item!)).toEqual({
      kind: "file",
      label: "2026-12-07-project-constitution.md",
      title: "2026-12-07-project-constitution.md",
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
    expect(panel.textContent).toContain("File comment · 2026-12-07-project-constitution.md");
    expect(panel.innerHTML).not.toMatch(/message-thread|file-reader|lens_thread|<your reply>|42-48|escalation|\/home\//);

    const openBtn = screen.getByRole("button", {
      name: "Open 2026-12-07-project-constitution.md",
    });
    fireEvent.click(openBtn);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(item);
  });

  it("says of comments on a moved place and on a page only which file", async () => {
    const items = [driftedEnvelope, fileMarkEnvelope, `Principal, on ${PDF_PATH}, "the queue" (TH-413):\n"Clarify"\nReply here. More: lens thread history TH-413`]
      .map((body, index) => rowInboxItems({ key: "r" + index, body: `<nexus from="Principal" kind="human" scope="dm" id="m_${index}">${body}</nexus>`,
        mine: true, sessionId: "s_coordinator", author: "Principal", authorKind: "human", when: 2000 + index })[0]!);
    render(<InboxHarness items={items} onOpen={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /^Inbox/i }));
    const panel = await screen.findByTestId("nexus-inbox-panel");
    expect(panel.textContent).toContain("Commented on architecture.pdf");
    expect(panel.innerHTML).not.toMatch(/mark 3|drifted|rebase|queue|Clarify|Reply here|\/home\//);
  });

  it.each([
    ["dm", fileEnvelope, true],
    ["thread", fileEnvelope, false],
    ["session", fileSent, false],
    ["dm", fileSent, true],
    ["dm", legacyFileEnvelope, false],
  ] as const)("draws a file's comment in a %s as one line that opens the file there (%#)", (mode, body, mine) => {
    plugin.activate(fakeCtx());
    const row = transcriptRow(mode, body, mine);
    const Renderer = getSpecialChatRowRenderer(row);
    if (!Renderer) throw new Error("Expected an active renderer");
    const { container } = render(<Renderer {...row} />);
    expect(container.textContent).toBe(`${mine ? "Principal" : "coordinator"} commented on 2026-12-07-project-constitution.md`);
    expect(container.innerHTML).not.toMatch(/\/home\/|42-48|escalation/);
    fireEvent.click(screen.getByRole("button"));
    expect(openChatFileInRailMock).toHaveBeenCalledExactlyOnceWith(CONSTITUTION_PATH, { commentThreadRef: body === legacyFileEnvelope ? "TH-420" : "TH-398" });
  });

  it("draws an agent's answer on a file with its words and the way there", async () => {
    plugin.activate(fakeCtx());
    const row = transcriptRow("dm", trailingFileHeader + "\nTightened the rule.", false);
    const Renderer = getSpecialChatRowRenderer(row)!;
    const { container } = render(<Renderer {...row} />);
    expect(container.querySelector(".nx-abc-title")?.textContent).toContain("answer");
    expect(await screen.findByText("Tightened the rule.")).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|file-reader|TH-398/);
    fireEvent.click(container.querySelector<HTMLButtonElement>(".nx-abc-foot button")!);
    expect(openChatFileInRailMock).toHaveBeenCalledExactlyOnceWith(CONSTITUTION_PATH, { commentThreadRef: "TH-398" });
  });

  it("quotes file comments from their TH-<n> thread and excludes them from listItemRowProof", () => {
    plugin.activate(fakeCtx());
    const row = transcriptRow("dm", fileEnvelope, false);
    expect(row.metadata).toMatchObject({
      fileDiscussion: {
        fileKind: "file",
        threadRef: "TH-398",
        filePath: CONSTITUTION_PATH,
        fileName: "2026-12-07-project-constitution.md",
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
    fileEnvelope + "\nunrelated",
    "prose " + fileEnvelope,
    // Cross-source / cross-type mismatches must fail closed:
    fileEnvelope.replace('"source":"file-reader"', '"source":"action-board"'),
    fileEnvelope.replace('"type":"file"', '"type":"task"'),
    fileEnvelope.replace('"type":"file"', '"type":"decision"'),
    fileEnvelope.replace('"TH-398"', '"T-12/TH-398"'),
    fileEnvelope.replace('"TH-398"', '"TH-0"'),
    fileEnvelope.replace('"seq":0', '"seq":-1'),
    legacyFileEnvelope.replace('"start_line":10', '"start_line":0'),
    legacyFileEnvelope.replace('"drifted":true', '"drifted":"yes"'),
  ])("leaves malformed or mismatched file-reader messages as plain text", (body) => {
    const row = transcriptRow("session", body, true);
    expect(row.content).toBe(body);
    expect(row.renderKind).toBeUndefined();
  });
});
