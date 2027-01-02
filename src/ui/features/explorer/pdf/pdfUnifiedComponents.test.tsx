// @vitest-environment jsdom
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { ReviewMark, ReviewSuggestion, ReviewVersion } from "@/runtime/types/reviews";
import { PdfTrackedSuggestionsOverlay } from "./PdfTrackedSuggestionsOverlay";
import { PdfInlineAskPopover } from "./PdfInlineAskPopover";
import { PdfAmbientAiBar } from "./PdfAmbientAiBar";
import { PdfHistoryDrawer } from "./PdfHistoryDrawer";
import { PdfSignDrawer } from "./PdfSignDrawer";
import { PdfMarkFloatingCard, PdfPageMarksLayer } from "./PdfMarkOverlay";
import { createInitialSnapshot } from "./pdfDocumentModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TARGETS: CommentDeliveryTarget[] = [
  {
    linkId: "link-triage",
    label: "triage",
    state: "online",
    recipient: { projectId: "proj-1", kind: "nexus", source: "nexus", targetId: "triage" },
  },
  {
    linkId: "link-pilot",
    label: "pilot",
    state: "online",
    recipient: { projectId: "proj-1", kind: "nexus", source: "nexus", targetId: "pilot" },
  },
];

function makeSuggestion(overrides: Partial<ReviewSuggestion> = {}): ReviewSuggestion {
  return {
    id: "SUG-1",
    path: "/tmp/doc.pdf",
    thread_id: null,
    author: "triage",
    summary: "Tighten latency clause",
    base_hash: "h1",
    kind: "text_replace",
    page: 1,
    rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.05 },
    before_text: "2.4x under burst load",
    after_text: "3.1x under peak load",
    anchor_key: "p1:b1",
    payload: {},
    status: "pending",
    created_at: 1000,
    updated_at: 1000,
    ...overrides,
  };
}

describe("unified PDF components", () => {
  it("renders pending tracked suggestions on the page, supports Accept/Reject/Follow up, and stops pointer propagation", () => {
    const onAccept = vi.fn();
    const onReject = vi.fn();
    const onFollowUp = vi.fn();
    const parentPointerDown = vi.fn();

    render(
      <div onPointerDown={parentPointerDown}>
        <PdfTrackedSuggestionsOverlay
          pageNumber={1}
          suggestions={[
            makeSuggestion({ id: "SUG-1" }),
            makeSuggestion({
              id: "SUG-2",
              kind: "pdf_patch",
              rect: null,
              author: "pilot",
              summary: "Update table utilization",
            }),
            makeSuggestion({ id: "SUG-ACCEPTED", status: "accepted" }),
            makeSuggestion({ id: "SUG-PAGE2", page: 2 }),
          ]}
          onAccept={onAccept}
          onReject={onReject}
          onFollowUp={onFollowUp}
        />
      </div>,
    );

    expect(screen.getByText("2.4x under burst load")).toBeTruthy();
    expect(screen.getByText("3.1x under peak load")).toBeTruthy();
    expect(screen.getByText("Update table utilization")).toBeTruthy();
    expect(screen.queryByText("SUG-ACCEPTED")).toBeNull();

    const acceptBtn = screen.getByRole("button", { name: "Accept @triage suggestion" });
    fireEvent.pointerDown(acceptBtn);
    fireEvent.click(acceptBtn);
    expect(parentPointerDown).not.toHaveBeenCalled();
    expect(onAccept).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Reject @triage suggestion" }));
    expect(onReject).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Follow up with @triage" }));
    expect(onFollowUp).toHaveBeenCalledTimes(1);
  });

  it("renders PdfInlineAskPopover with @agent selector, Saves first indicator, quick chips, Comment switch, and preserves input on error", async () => {
    const onSend = vi.fn().mockRejectedValueOnce(new Error("Network error"));
    const onSwitchToComment = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <PdfInlineAskPopover
        open={true}
        selection={{
          page: 1,
          rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.05 },
          quote: "Executive summary",
        }}
        anchorBounds={{ left: 80, top: 120, right: 320, bottom: 150 }}
        containerBounds={{ left: 0, top: 0, right: 640, bottom: 700 }}
        targets={TARGETS}
        selectedLinkId="link-triage"
        onSelectLinkId={vi.fn()}
        dirty={true}
        phase="idle"
        onSend={onSend}
        onSwitchToComment={onSwitchToComment}
        onClose={onClose}
      />,
    );

    expect(screen.getByText("Saves first")).toBeTruthy();
    const input = screen.getByLabelText("Prompt for selected PDF region") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Verify Q4 numbers" } });
    fireEvent.submit(input.closest("form")!);
    expect(onSend).toHaveBeenCalledWith("Verify Q4 numbers", TARGETS[0]);
    await Promise.resolve();
    // Prompt text stays intact on failure
    expect(input.value).toBe("Verify Q4 numbers");

    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(onSwitchToComment).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Gracefully handles no configured agents
    rerender(
      <PdfInlineAskPopover
        open={true}
        selection={{ page: 1, rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.05 } }}
        targets={[]}
        selectedLinkId=""
        onSelectLinkId={vi.fn()}
        deliveryUnavailableReason="No agent linked to this project yet."
        onSend={onSend}
        onSwitchToComment={onSwitchToComment}
        onClose={onClose}
      />,
    );
    expect(screen.getByText("No agent linked to this project yet.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Send prompt" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("focuses PdfAmbientAiBar on Cmd/Ctrl+K inside scope and shows Saves first when dirty", () => {
    const scopeRef = createRef<HTMLDivElement>();
    const onSend = vi.fn();

    render(
      <div ref={scopeRef}>
        <button type="button">Inside PDF</button>
        <PdfAmbientAiBar
          targets={TARGETS}
          selectedLinkId="link-pilot"
          onSelectLinkId={vi.fn()}
          dirty={true}
          scopeRef={scopeRef}
          onSend={onSend}
        />
      </div>,
    );

    const insideBtn = screen.getByRole("button", { name: "Inside PDF" });
    insideBtn.focus();
    fireEvent.keyDown(insideBtn, { key: "k", metaKey: true });

    const ambientInput = screen.getByLabelText("Ask AI about this PDF") as HTMLInputElement;
    expect(document.activeElement).toBe(ambientInput);
    expect(screen.getByText("Saves first")).toBeTruthy();

    fireEvent.change(ambientInput, { target: { value: "Summarize risk" } });
    fireEvent.submit(ambientInput.closest("form")!);
    expect(onSend).toHaveBeenCalledWith("Summarize risk", TARGETS[1]);
  });

  it("lets a non-project PDF assign an owner without choosing the roster's first agent for edit requests", async () => {
    const onSend = vi.fn();
    const onSelectLinkId = vi.fn();
    const bar = (linkId: string, ownerSaving = false) => (
      <PdfAmbientAiBar
        fileOwnerMode
        ownerSaving={ownerSaving}
        targets={TARGETS}
        selectedLinkId={linkId}
        onSelectLinkId={onSelectLinkId}
        onSend={onSend}
      />
    );
    const { rerender } = render(bar(""));
    const chooser = screen.getByRole<HTMLSelectElement>("combobox", { name: "Choose agent" });
    const editor = screen.getByRole<HTMLInputElement>("textbox", { name: "Ask AI about this PDF" });
    expect(chooser.disabled).toBe(false);
    expect(chooser.value).toBe("");
    expect(editor.disabled).toBe(true);
    fireEvent.change(chooser, { target: { value: "link-pilot" } });
    expect(onSelectLinkId).toHaveBeenCalledWith("link-pilot");

    rerender(bar("", true));
    expect(chooser.disabled).toBe(true);
    expect(editor.disabled).toBe(true);

    rerender(bar("link-pilot"));
    expect(chooser.value).toBe("link-pilot");
    expect(editor.disabled).toBe(false);
    fireEvent.change(editor, { target: { value: "Make the heading clearer" } });
    await act(async () => fireEvent.submit(editor.closest("form")!));
    expect(onSend).toHaveBeenCalledWith("Make the heading clearer", TARGETS[1]);
  });

  it("s1: a PDF note is saved, never sent, with or without an @mention (no Send-to checkbox or owner setup) with the @ hint", async () => {
    const stageRef = createRef<HTMLDivElement>();
    const scrollRef = createRef<HTMLDivElement>();
    const onCreateMark = vi.fn();
    const anchor = { page: 1, x: 0.2, y: 0.3, width: 0.25, height: 0.08 };
    render(
      <div ref={stageRef}>
        <div ref={scrollRef}><div data-pdf-page-number="1" /></div>
        <PdfMarkFloatingCard
          picture={{ missing: false, with: async (files) => files }}
          path="/tmp/doc.pdf"
          stageRef={stageRef}
          scrollRef={scrollRef}
          positionKey="/tmp/doc.pdf"
          pageCount={1}
          displayWidth={680}
          zoom={1}
          activeMark={null}
          draftAnchor={anchor}
          minimized={false}
          onMinimize={vi.fn()}
          onRestore={vi.fn()}
          onClose={vi.fn()}
          targets={TARGETS}
          selectedLinkId=""
          onCreateMark={onCreateMark}
          onReplyMark={vi.fn()}
          onResolveMark={vi.fn()}
          onDeleteMark={vi.fn()}
        />
      </div>,
    );
    expect(screen.queryByRole("checkbox", { name: /Send to/i })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Agent recipient for new note" })).toBeNull();
    // r1.1 #5 (Operator: visual, not wordy): no hint line in the comment box; the field's tooltip says it.
    expect(screen.queryByText("Mention @agent to route this note; Send sends all waiting notes")).toBeNull();

    const editor = screen.getByRole("textbox", { name: "What should change, and how?" });
    expect(screen.getByRole("button", { name: "Save" }).getAttribute("title")).toBe("Mention @agent to route this note; Send sends all waiting notes");

    // Plain note without @mention saves locally without sending.
    fireEvent.change(editor, { target: { value: "Local note only" } });
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    // the comment box has no camera; Save hands over the text only.
    expect(onCreateMark).toHaveBeenLastCalledWith(anchor, "Local note only", []);
    expect(screen.queryByRole("button", { name: /Include screenshot/ })).toBeNull();

    // Explicit @mention sends directly to that agent without any owner setup.
    fireEvent.change(editor, { target: { value: "@triage review this section" } });
    // a mention send carries no screenshot, so the hint no longer promises one.
    // A mention only says who gets the note; the page's Send island sends it.
    expect(screen.queryByText(/Will send to/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save & Send" })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    expect(onCreateMark).toHaveBeenLastCalledWith(anchor, "@triage review this section", []);
  });

  it("renders PdfHistoryDrawer with Unified Undo Stack, merged quick saves, pending AI count, and Restore", () => {
    const onUndo = vi.fn();
    const onRedo = vi.fn();
    const onRestoreVersion = vi.fn();
    const snap = createInitialSnapshot(1);

    const versions: ReviewVersion[] = [
      {
        number: 1,
        hash: "h1",
        source_hash: "h1",
        author: "Host",
        created_at: 1000,
        edits: [],
        texts: {},
        kind: "initial",
        summary: "Initial PDF",
        merged_count: 1,
      },
      {
        number: 2,
        hash: "h2",
        source_hash: "h2",
        author: "Host",
        created_at: 2000,
        edits: [],
        texts: {},
        kind: "manual",
        summary: "Manual edits",
        merged_count: 3,
      },
      {
        number: 3,
        hash: "h3",
        source_hash: "h3",
        author: "triage",
        created_at: 3000,
        edits: [],
        texts: {},
        kind: "return",
        summary: "Raw return blob",
      },
      {
        number: 4,
        hash: "h4",
        source_hash: "h4",
        author: "Host",
        created_at: 4000,
        edits: [
          {
            key: "pdf:0.0",
            page: 1,
            before: "Old",
            after: "New",
            anchor: { x: 0.1, y: 0.1, width: 0.3, height: 0.05, page: 1 },
          },
        ],
        texts: {},
        kind: "manual",
        summary: "Legacy overlay snapshot",
      },
    ];

    render(
      <PdfHistoryDrawer
        open={true}
        onClose={vi.fn()}
        undoEntries={[
          { snapshot: snap, label: "Manual edit", kind: "manual" },
          { snapshot: snap, label: "Accepted @triage", kind: "ai_accept" },
        ]}
        redoEntries={[{ snapshot: snap, label: "Rejected @pilot", kind: "ai_reject" }]}
        canUndo={true}
        canRedo={true}
        onUndo={onUndo}
        onRedo={onRedo}
        versions={versions}
        currentVersionNumber={2}
        pendingSuggestionsCount={2}
        onRestoreVersion={onRestoreVersion}
      />,
    );

    expect(screen.getByText("Accepted @triage")).toBeTruthy();
    expect(screen.getByText("Manual edit")).toBeTruthy();
    expect(screen.getByText("Rejected @pilot")).toBeTruthy();
    expect(screen.getByText("3 quick saves merged")).toBeTruthy();
    expect(screen.getByText("2 AI pending")).toBeTruthy();
    expect(screen.queryByText("Raw return blob")).toBeNull();
    expect(screen.getByText("Legacy overlays")).toBeTruthy();

    const legacyRestoreBtn = screen.getByRole("button", { name: "Restore v4" }) as HTMLButtonElement;
    expect(legacyRestoreBtn.disabled).toBe(true);
    expect(legacyRestoreBtn.title).toContain("Legacy overlay version");

    fireEvent.click(screen.getByRole("button", { name: "Undo last action" }));
    expect(onUndo).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Restore v1" }));
    expect(onRestoreVersion).toHaveBeenCalledWith(1);
  });

  it("renders numbered mark pins and movable/minimisable PdfMarkFloatingCard with an @agent reply that is saved, not sent", () => {
    const stageRef = createRef<HTMLDivElement>();
    const scrollRef = createRef<HTMLDivElement>();
    const onSelectMark = vi.fn();
    const onReplyMark = vi.fn();

    const mark: ReviewMark = {
      number: 1,
      version: 1,
      page: 1,
      rect: [0.2, 0.3, 0.25, 0.08],
      key: null,
      quote: "Regional latency",
      kept_version: null,
      addressed_version: null,
      sent: false,
      working: false,
      agent: "triage",
      thread: {
        id: "th-1",
        ref: "thread:th-1",
        subject_kind: "file_mark",
        subject_key: "/tmp/doc.pdf",
        subject: { kind: "file_mark" } as unknown as ReviewMark["thread"]["subject"],
        subject_ref: null,
        project_id: "proj-1",
        title: null,
        state: "open",
        entry_count: 1,
        created_at: 1000,
        closed_at: null,
      },
      entries: [
        {
          id: "e1",
          ref: "entry:e1",
          thread_id: "th-1",
          number: 1,
          kind: "note",
          author: { type: "user", id: "host", label: "Host" },
          source: "local_user",
          relay: null,
          body: "Verify 15s failover",
          created_at: 1000,
          recipients: [],
        },
      ],
    };

    const { rerender } = render(
      <div ref={stageRef}>
        <div ref={scrollRef}>
          <div data-pdf-page-number="1">
            <PdfPageMarksLayer
              pageNumber={1}
              marks={[mark]}
              activeMarkId="th-1"
              onSelectMark={onSelectMark}
            />
          </div>
        </div>
        <PdfMarkFloatingCard
          picture={{ missing: false, with: async (files) => files }}
          path="/tmp/doc.pdf"
          stageRef={stageRef}
          scrollRef={scrollRef}
          positionKey="/tmp/doc.pdf"
          pageCount={1}
          displayWidth={680}
          zoom={1}
          activeMark={mark}
          draftAnchor={null}
          minimized={false}
          onMinimize={vi.fn()}
          onRestore={vi.fn()}
          onClose={vi.fn()}
          targets={TARGETS}
          selectedLinkId="link-triage"
          onCreateMark={vi.fn()}
          onReplyMark={onReplyMark}
          onResolveMark={vi.fn()}
          onDeleteMark={vi.fn()}
        />
      </div>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Comment thread 1" }));
    expect(onSelectMark).toHaveBeenCalledWith("th-1");

    const replyInput = screen.getByRole("textbox", { name: "Reply" });
    fireEvent.change(replyInput, { target: { value: "@triage please verify" } });
    // Save never sends, so there is no "Will send to" or "Saves first" on the card.
    expect(screen.queryByText(/Will send to/)).toBeNull();
    expect(screen.queryByText("Saves first")).toBeNull();

    fireEvent.keyDown(replyInput, { key: "Enter", ctrlKey: true });
    expect(onReplyMark).toHaveBeenCalledWith(mark, "@triage please verify", []);

    // Minimized state renders pin badge
    rerender(
      <div ref={stageRef}>
        <div ref={scrollRef} />
        <PdfMarkFloatingCard
          picture={{ missing: false, with: async (files) => files }}
          path="/tmp/doc.pdf"
          stageRef={stageRef}
          scrollRef={scrollRef}
          positionKey="/tmp/doc.pdf"
          pageCount={1}
          displayWidth={680}
          zoom={1}
          activeMark={mark}
          draftAnchor={null}
          minimized={true}
          onMinimize={vi.fn()}
          onRestore={vi.fn()}
          onClose={vi.fn()}
          targets={TARGETS}
          selectedLinkId="link-triage"
          onCreateMark={vi.fn()}
          onReplyMark={onReplyMark}
          onResolveMark={vi.fn()}
          onDeleteMark={vi.fn()}
        />
      </div>,
    );
    expect(screen.getByRole("button", { name: "Restore Note 1" })).toBeTruthy();
  });

  it("closes PdfHistoryDrawer on Escape as a focusable dialog and ignores composing Escape", () => {
    const onClose = vi.fn();
    render(
      <PdfHistoryDrawer
        open={true}
        onClose={onClose}
        undoEntries={[]}
        redoEntries={[]}
        canUndo={false}
        canRedo={false}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        versions={[]}
        onRestoreVersion={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "History and unified undo" });
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes PdfSignDrawer on Escape and submits typed signatures on non-composing Enter", () => {
    const onClose = vi.fn();
    const onPlaceSignature = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      clearRect: vi.fn(),
      fillText: vi.fn(),
      lineCap: "round",
      lineJoin: "round",
      lineWidth: 2,
      strokeStyle: "",
      fillStyle: "",
      font: "",
      textBaseline: "middle",
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AA==");

    render(
      <PdfSignDrawer
        activePageNumber={1}
        hasSignatureOnActivePage={false}
        onPlaceSignature={onPlaceSignature}
        onClearPageSignatures={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Type" }));
    const input = screen.getByLabelText("Typed visual signature");
    fireEvent.change(input, { target: { value: "Ada Lovelace" } });
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      fireEvent.keyDown(input, { key: "Enter", ...composing });
      fireEvent.keyDown(input, { key: "Escape", ...composing });
    }
    expect(onPlaceSignature).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPlaceSignature).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
