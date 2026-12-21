// @vitest-environment jsdom
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type {
  ActionItemAssociationsResult,
  ActionItemDocument,
  ActionItemDocumentImageResult,
  ActionItemLink,
  ActionItemLinkKind,
} from "@/runtime/types/projects";
import type { LensActionItemsRuntime } from "@/runtime/LensRuntimeContract";
import { domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { TicketLinks } from "./BoardLinkPicker";
import { ActionBoardAssociations, LENS_FILE_PATH_MIME } from "./ActionBoardAssociations";
import { ActionItemAssociationMeta, ActionItemBlockedChip } from "./ActionBoardBlockedMark";
import { ActionCardFace, ActionItemMeta } from "./ActionBoardCard";
import { ActionDetail } from "./ActionBoardDetail";

const SAMPLE_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const SAMPLE_PNG_DATA_URL_2 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeItem(id: string, ref: string, title: string, patch: Partial<ActionItem> = {}): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    ref,
    title,
    description: "Some description text.",
    status: "in_progress",
    project: "Lens",
    egregoreProjectId: "p1",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    ...patch,
  };
}

function makeDoc(id: string, itemId: string, patch: Partial<ActionItemDocument> = {}): ActionItemDocument {
  return {
    id,
    item_id: itemId,
    kind: "file",
    target: "/home/user/project/spec.md",
    label: "",
    file_name: "spec.md",
    location: "project",
    exists: true,
    is_image: false,
    created_at: 1_700_000_000_000,
    created_by: "user",
    ...patch,
  };
}

function makeLink(id: string, kind: ActionItemLinkKind, targetItemId: string, ref: string, title: string, patch: Partial<ActionItemLink> = {}): ActionItemLink {
  return {
    id,
    kind,
    target_item_id: targetItemId,
    target_ref: ref,
    target_title: title,
    target_status: "in_progress",
    target_status_kind: "active",
    target_assignee: { type: "profile", id: "navigator" },
    target_project_id: "p1",
    created_at: 1_700_000_000_000,
    created_by: "user",
    ...patch,
  };
}

function createMockActionItemsRuntime(overrides: Partial<LensActionItemsRuntime> = {}): LensActionItemsRuntime {
  const base = domainActionItemsRuntime();
  return {
    ...base,
    listAssociations: async (itemId: string): Promise<ActionItemAssociationsResult> => ({
      item_id: itemId,
      documents: [],
      links: [],
      blocked: false,
      blocked_by_refs: [],
    }),
    removeDocument: async () => true,
    readDocumentImage: async (docId: string): Promise<ActionItemDocumentImageResult> => ({
      document_id: docId,
      mime_type: "image/png",
      byte_length: 68,
      data_url: SAMPLE_PNG_DATA_URL,
    }),
    removeLink: async () => true,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ActionBoardAssociations — ticket page folds", () => {
  it("counts each linked document once and marks only confirmed missing files", async () => {
    const item = makeItem("t1", "T-1", "Docs", {
      activeReview: { roundRef: "R-1", round: 1, reviewerId: "tester", pin: "abc123" },
    });
    const documents = [
      makeDoc("d1", item.id, { exists: false }),
      makeDoc("d2", item.id, { exists: false, kind: "url", target: "https://example.com" }),
      makeDoc("d3", item.id, { is_image: true, target: "/img.png", file_name: "img.png" }),
    ];
    const row = {
      id: "board", fromId: item.id, toRef: "/plan.md", toType: "document", kind: "documented_by",
      toVersion: null, createdAt: 1, updatedAt: 1, state: "active", metadata: {}, docState: "draft" as const,
    };
    installLensRuntime(createTestRuntime({ actionItems: createMockActionItemsRuntime({
      listAssociations: async () => ({ item_id: item.id, documents, links: [], blocked: false, blocked_by_refs: [] }),
      readDocumentImage: async () => { throw new Error("Preview failed"); },
    }) }));
    render(<TicketLinks.Provider value={{
      rows: [row, { ...row, id: "d1" }],
      render: link => <span key={link.id}>{link.toRef}</span>,
    }}><ActionBoardAssociations item={item} ticketPage /></TicketLinks.Provider>);
    const count = await screen.findByLabelText("4 linked documents");
    const fold = screen.getByRole("button", { name: /^Documents/ });
    expect(fold.contains(count)).toBe(true);
    expect(within(fold).getByText("1 missing")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "+ Add link" })).toBeNull();
    fireEvent.click(fold);
    const docs = screen.getByRole("region", { name: "Documents" });
    expect(within(docs).getByText("/plan.md")).toBeTruthy();
    fireEvent.click(within(docs).getByRole("button", { name: "+ Add link" }));
    expect(within(docs).getByText("Cancel link")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Related" }));
    const related = screen.getByRole("region", { name: "Related" });
    expect(within(related).getByText("Reviewed by")).toBeTruthy();
    expect(within(related).getByText("abc123")).toBeTruthy();
  });

  it("opens Documents for a collapsed drop or forwarded path and consumes each drop once", async () => {
    const item = makeItem("drops", "T-2", "Drops");
    const addDocument = vi.fn(async () => makeDoc("d", item.id));
    installLensRuntime(createTestRuntime({ actionItems: createMockActionItemsRuntime({ addDocument }) }));
    const view = render(<ActionBoardAssociations item={item} ticketPage />);
    const fold = screen.getByRole("button", { name: /^Documents/ });
    expect(fold.textContent).not.toContain("missing");
    const dataTransfer = { types: [LENS_FILE_PATH_MIME], getData: () => "/one.md" };
    fireEvent.dragOver(fold, { dataTransfer });
    fireEvent.drop(fold, { dataTransfer });
    await waitFor(() => expect(addDocument).toHaveBeenCalledTimes(1));
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(fold);
    const forwarded = () => <ActionBoardAssociations item={item} ticketPage externalDropRequest={{ path: "/two.md", nonce: 1 }} />;
    view.rerender(forwarded());
    await waitFor(() => expect(addDocument).toHaveBeenCalledTimes(2));
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(fold);
    view.rerender(forwarded());
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(addDocument).toHaveBeenCalledTimes(2);
  });
});

describe("ActionBoardAssociations — Documents", () => {
  it("requests just the visible thumbnails once each as images settle and the grid expands", async () => {
    const item = makeItem("t1", "T-1", "Photos");
    const documents = Array.from({ length: 9 }, (_, index) =>
      makeDoc(String(index), item.id, { file_name: index + ".png", is_image: true }));
    const pending = new Map<string, () => void>();
    const readDocumentImage = vi.fn((id: string) => new Promise<ActionItemDocumentImageResult>(resolve => {
      pending.set(id, () => resolve({ document_id: id, mime_type: "image/png", byte_length: 68, data_url: SAMPLE_PNG_DATA_URL }));
    }));
    installLensRuntime(createTestRuntime({ actionItems: createMockActionItemsRuntime({
      listAssociations: async () => ({ item_id: item.id, documents, links: [], blocked: false, blocked_by_refs: [] }),
      readDocumentImage,
    }) }));
    render(<ActionBoardAssociations item={item} />);
    const more = await screen.findByRole("button", { name: "Show 2 more images" });
    expect(readDocumentImage.mock.calls.flat()).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
    await act(async () => pending.get("1")!());
    expect(screen.getByAltText("1.png")).toBeTruthy();
    expect(readDocumentImage).toHaveBeenCalledTimes(7);
    fireEvent.click(more);
    expect(readDocumentImage.mock.calls.flat()).toEqual(documents.map(doc => doc.id));
    await act(async () => pending.get("0")!());
    expect(screen.getByAltText("0.png")).toBeTruthy();
    expect(readDocumentImage).toHaveBeenCalledTimes(9);
  });

  it("renders file row, URL row, missing file state, and image thumbnail via readDocumentImage (never file://)", async () => {
    const item = makeItem("t1", "T-242", "Clear saved draft");
    const docs: ActionItemDocument[] = [
      makeDoc("d1", "t1", {
        kind: "file",
        target: "/home/user/docs/audit.md",
        file_name: "audit.md",
        location: "docs",
        exists: true,
        is_image: false,
      }),
      makeDoc("d2", "t1", {
        kind: "url",
        target: "https://nexus.egregorelabs.io/docs",
        file_name: "nexus.egregorelabs.io/docs",
        location: "web",
        exists: true,
        is_image: false,
      }),
      makeDoc("d3", "t1", {
        kind: "file",
        target: "/home/user/docs/missing-spec.pdf",
        file_name: "missing-spec.pdf",
        location: "docs",
        exists: false,
        is_image: false,
      }),
      makeDoc("d4", "t1", {
        kind: "file",
        target: "/home/user/shots/preview.png",
        file_name: "preview.png",
        location: "shots",
        exists: true,
        is_image: true,
      }),
    ];
    const readDocumentImage = vi.fn(async (docId: string) => ({
      document_id: docId,
      mime_type: "image/png",
      byte_length: 68,
      data_url: SAMPLE_PNG_DATA_URL,
    }));

    installLensRuntime(
      createTestRuntime({
        actionItems: createMockActionItemsRuntime({
          listAssociations: async () => ({
            item_id: "t1",
            documents: docs,
            links: [],
            blocked: false,
            blocked_by_refs: [],
          }),
          readDocumentImage,
        }),
      }),
    );

    render(<ActionBoardAssociations item={item} />);

    expect(await screen.findByText("audit.md")).toBeTruthy();
    expect(screen.getByText("nexus.egregorelabs.io/docs")).toBeTruthy();
    expect(screen.getByText("missing-spec.pdf")).toBeTruthy();
    expect(screen.getByText("Missing")).toBeTruthy();

    // Image thumbnail is loaded via readDocumentImage(doc.id), never file://
    await waitFor(() => {
      expect(readDocumentImage).toHaveBeenCalledWith("d4");
    });
    const thumbImg = (await screen.findByAltText("preview.png")) as HTMLImageElement;
    expect(thumbImg.getAttribute("src")).toBe(SAMPLE_PNG_DATA_URL);
    expect(thumbImg.getAttribute("src")?.startsWith("file://")).toBe(false);

    // Clicking the thumbnail opens full-size preview modal
    fireEvent.click(thumbImg.closest("button")!);
    const dialog = await screen.findByRole("dialog", { name: /preview\.png/i });
    const modalImg = within(dialog).getByAltText("preview.png") as HTMLImageElement;
    expect(modalImg.getAttribute("src")).toBe(SAMPLE_PNG_DATA_URL);
    expect(within(dialog).getByText("Open in Files")).toBeTruthy();

    // Escape closes the modal
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("supports + add path/URL, drag-drop application/x-lens-file-path, and remove + undo", async () => {
    const item = makeItem("t1", "T-242", "Clear saved draft");
    let docs: ActionItemDocument[] = [];
    let seq = 1;

    const addDocument = vi.fn(async (input: { item_id: string; kind: "file" | "url"; target: string; label?: string }) => {
      const created = makeDoc(`d${seq++}`, input.item_id, {
        kind: input.kind,
        target: input.target,
        label: input.label ?? "",
        file_name: input.target.split("/").pop() || input.target,
        location: input.kind === "url" ? "web" : "docs",
      });
      docs = [...docs, created];
      return created;
    });
    const removeDocument = vi.fn(async (id: string) => {
      docs = docs.filter((d) => d.id !== id);
      return true;
    });

    installLensRuntime(
      createTestRuntime({
        actionItems: createMockActionItemsRuntime({
          listAssociations: async () => ({
            item_id: "t1",
            documents: [...docs],
            links: [],
            blocked: false,
            blocked_by_refs: [],
          }),
          addDocument,
          removeDocument,
        }),
      }),
    );

    render(<ActionBoardAssociations item={item} />);

    // Open inline + add box and add a URL
    const addDocBtn = await screen.findByRole("button", { name: /link a document/i });
    fireEvent.click(addDocBtn);
    const input = screen.getByLabelText(/document path or url/i);
    fireEvent.change(input, { target: { value: "https://example.com/guide" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(addDocument).toHaveBeenCalledWith(
        expect.objectContaining({ item_id: "t1", kind: "url", target: "https://example.com/guide" }),
      );
    });
    expect(await screen.findByText("guide")).toBeTruthy();

    // Drag-drop a file path onto the Documents section
    const docsSection = screen.getByRole("region", { name: /documents/i });
    const dataTransfer = {
      types: [LENS_FILE_PATH_MIME],
      getData: (type: string) => (type === LENS_FILE_PATH_MIME ? "/home/user/repo/README.md" : ""),
      dropEffect: "link",
    };
    fireEvent.dragOver(docsSection, { dataTransfer });
    fireEvent.drop(docsSection, { dataTransfer });

    await waitFor(() => {
      expect(addDocument).toHaveBeenCalledWith(
        expect.objectContaining({ item_id: "t1", kind: "file", target: "/home/user/repo/README.md" }),
      );
    });
    expect(await screen.findByText("README.md")).toBeTruthy();

    // Remove README.md and click Undo
    const removeBtn = screen.getByRole("button", { name: /remove README\.md/i });
    fireEvent.click(removeBtn);
    await waitFor(() => {
      expect(removeDocument).toHaveBeenCalled();
    });
    const undoBtn = await screen.findByRole("button", { name: /^undo$/i });
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(addDocument).toHaveBeenCalledTimes(3);
    });
  });
});

describe("ActionBoardAssociations — Related tickets & Blocked derivation", () => {
  it("renders outgoing & inverse wording, supports changing kind, removing, and clearing Blocked chip when blocker is done", async () => {
    const item = makeItem("t242", "T-242", "Main ticket", {
      blocked: true,
      blockedByCount: 1,
      blockedByRefs: ["T-156"],
    });
    let links: ActionItemLink[] = [
      makeLink("l1", "blocked_by", "t156", "T-156", "Slow sends", { target_status: "in_progress", target_status_kind: "active" }),
      makeLink("l2", "blocks", "t250", "T-250", "Downstream work"),
      makeLink("l3", "duplicates", "t243", "T-243", "Dup A"),
      makeLink("l4", "duplicated_by", "t244", "T-244", "Dup B", { target_status: "cancelled", target_status_kind: "dropped" }),
      makeLink("l5", "causes", "t246", "T-246", "Symptom A"),
      makeLink("l6", "caused_by", "t247", "T-247", "Root cause"),
      makeLink("l7", "relates_to", "t248", "T-248", "Neighbor"),
    ];

    const updateLink = vi.fn(async (input: { id: string; kind: ActionItemLinkKind; item_id?: string }) => {
      links = links.map((l) => (l.id === input.id ? { ...l, kind: input.kind } : l));
      return links.find((l) => l.id === input.id)!;
    });
    const removeLink = vi.fn(async (id: string) => {
      links = links.filter((l) => l.id !== id);
      return true;
    });

    installLensRuntime(
      createTestRuntime({
        actionItems: createMockActionItemsRuntime({
          listAssociations: async () => ({
            item_id: "t242",
            documents: [],
            links: [...links],
            blocked: links.some((l) => l.kind === "blocked_by" && l.target_status_kind !== "done" && l.target_status_kind !== "dropped"),
            blocked_by_refs: links
              .filter((l) => l.kind === "blocked_by" && l.target_status_kind !== "done" && l.target_status_kind !== "dropped")
              .map((l) => l.target_ref ?? ""),
          }),
          updateLink,
          removeLink,
        }),
      }),
    );

    const { rerender } = render(
      <>
        <ActionItemBlockedChip item={item} />
        <ActionBoardAssociations item={item} />
      </>,
    );

    expect(screen.getByText("Blocked")).toBeTruthy();
    expect(await screen.findByText("blocked by")).toBeTruthy();
    expect(screen.getByText("blocks")).toBeTruthy();
    expect(screen.getByText("duplicates")).toBeTruthy();
    expect(screen.getByText("duplicated by")).toBeTruthy();
    expect(screen.getByText("causes")).toBeTruthy();

    // 7 links -> folded after 5 rows, expand to verify remaining 2
    const moreBtn = screen.getByRole("button", { name: /2 more/i });
    fireEvent.click(moreBtn);
    expect(screen.getByText("caused by")).toBeTruthy();
    expect(screen.getByText("relates to")).toBeTruthy();

    // Change kind on l1 from blocked_by -> relates_to
    const kindBtn = screen.getByRole("button", { name: /blocked by.*change/i });
    fireEvent.click(kindBtn);
    const relatesOpt = await screen.findByRole("menuitem", { name: /^relates to$/i });
    fireEvent.click(relatesOpt);
    await waitFor(() => {
      expect(updateLink).toHaveBeenCalledWith({ id: "l1", kind: "relates_to", item_id: "t242" });
    });

    // Remove l2
    const rmBtn = screen.getByRole("button", { name: /remove link to T-250/i });
    fireEvent.click(rmBtn);
    await waitFor(() => {
      expect(removeLink).toHaveBeenCalledWith("l2");
    });

    // When blocker is done (item.blocked becomes false), Blocked chip clears
    const unblockedItem = makeItem("t242", "T-242", "Main ticket", { blocked: false, blockedByCount: 0, blockedByRefs: [] });
    rerender(
      <>
        <ActionItemBlockedChip item={unblockedItem} />
        <ActionBoardAssociations item={unblockedItem} />
      </>,
    );
    expect(screen.queryByText("Blocked")).toBeNull();
  });
});

describe("ActionBoardAssociations — Fencing & Error states", () => {
  it("does not request a retired visit's documents on the next runtime for the same ticket", async () => {
    const item = makeItem("t1", "T-1", "Photos");
    const photos = (id: string) => ({
      item_id: item.id, documents: [makeDoc(id, item.id, { file_name: id + ".png", is_image: true })],
      links: [], blocked: false, blocked_by_refs: [],
    });
    const oldRead = vi.fn(() => new Promise<ActionItemDocumentImageResult>(() => {}));
    installLensRuntime(createTestRuntime({ actionItems: createMockActionItemsRuntime({
      listAssociations: async () => photos("old"),
      readDocumentImage: oldRead,
    }) }));
    const view = render(<ActionBoardAssociations item={item} />);
    await waitFor(() => expect(oldRead).toHaveBeenCalledWith("old"));
    const newRead = vi.fn(createMockActionItemsRuntime().readDocumentImage);
    installLensRuntime(createTestRuntime({ actionItems: createMockActionItemsRuntime({
      listAssociations: async () => photos("new"),
      readDocumentImage: newRead,
    }) }));
    view.rerender(<ActionBoardAssociations item={item} />);
    await screen.findByAltText("new.png");
    expect(newRead.mock.calls).toEqual([["new"]]);
  });

  it("never displays T-1's in-flight thumbnail on T-2 after switching tickets", async () => {
    const t1 = makeItem("t1", "T-1", "First ticket");
    const t2 = makeItem("t2", "T-2", "Second ticket");

    let resolveT1Image!: (val: ActionItemDocumentImageResult) => void;
    const t1ImagePromise = new Promise<ActionItemDocumentImageResult>((resolve) => {
      resolveT1Image = resolve;
    });

    installLensRuntime(
      createTestRuntime({
        actionItems: createMockActionItemsRuntime({
          listAssociations: async (itemId) => {
            if (itemId === "t1") {
              return {
                item_id: "t1",
                documents: [makeDoc("d-t1", "t1", { file_name: "t1-shot.png", is_image: true, exists: true })],
                links: [],
                blocked: false,
                blocked_by_refs: [],
              };
            }
            return {
              item_id: "t2",
              documents: [makeDoc("d-t2", "t2", { file_name: "t2-shot.png", is_image: true, exists: true })],
              links: [],
              blocked: false,
              blocked_by_refs: [],
            };
          },
          readDocumentImage: async (docId) => {
            if (docId === "d-t1") return t1ImagePromise;
            return {
              document_id: docId,
              mime_type: "image/png",
              byte_length: 68,
              data_url: SAMPLE_PNG_DATA_URL_2,
            };
          },
        }),
      }),
    );

    const { rerender } = render(<ActionBoardAssociations item={t1} />);
    await waitFor(() => {
      expect(screen.getByRole("region", { name: /documents/i })).toBeTruthy();
    });

    // Switch to T-2 while T-1's image read is still in flight
    rerender(<ActionBoardAssociations item={t2} />);
    const t2Img = (await screen.findByAltText("t2-shot.png")) as HTMLImageElement;
    expect(t2Img.getAttribute("src")).toBe(SAMPLE_PNG_DATA_URL_2);

    // Now resolve T-1's stale image read
    await act(async () => {
      resolveT1Image({
        document_id: "d-t1",
        mime_type: "image/png",
        byte_length: 68,
        data_url: SAMPLE_PNG_DATA_URL,
      });
      await Promise.resolve();
    });

    expect(screen.queryByAltText("t1-shot.png")).toBeNull();
    expect((screen.getByAltText("t2-shot.png") as HTMLImageElement).getAttribute("src")).toBe(SAMPLE_PNG_DATA_URL_2);
  });

  it("shows a visible error alert when listAssociations fails and never pretends empty", async () => {
    const item = makeItem("t1", "T-1", "Broken read");
    installLensRuntime(
      createTestRuntime({
        actionItems: createMockActionItemsRuntime({
          listAssociations: async () => {
            throw new Error("database is locked");
          },
        }),
      }),
    );

    render(<ActionBoardAssociations item={item} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("database is locked");
    expect(screen.queryByText("0")).toBeNull();
  });
});

describe("Open card section order & closed-row / board-card indicators", () => {
  beforeEach(() => {
    installLensRuntime(
      createTestRuntime({
        actionItems: createMockActionItemsRuntime({
          listAssociations: async (itemId) => ({
            item_id: itemId,
            documents: [makeDoc("d1", itemId, { file_name: "notes.md" })],
            links: [makeLink("l1", "blocked_by", "t99", "T-99", "Blocker")],
            blocked: true,
            blocked_by_refs: ["T-99"],
          }),
        }),
      }),
    );
  });

  it("renders sections in exact order: Description -> Subtasks -> Documents -> Related -> Discussion", async () => {
    const story = makeItem("t1", "T-1", "Story", {
      description: "Story description body",
      blocked: true,
      blockedByCount: 1,
      blockedByRefs: ["T-99"],
    });
    const sub = makeItem("t2", "T-2", "Child subtask", { parent_id: "t1" });

    const { container } = render(
      <ActionDetail
        placement="list-row"
        editing={false}
        pendingSave={false}
        changingStatus={false}
        stored={story}
        draft={story}
        selected={story}
        dirty={false}
        subtasks={[sub]}
        renderSubtask={() => null}
        projectNameById={new Map()}
        projects={[]}
        onEdit={vi.fn()}
        onCancel={vi.fn()}
        onStatusChange={vi.fn()}
        onChange={vi.fn()}
        onClose={vi.fn()}
        onDelete={vi.fn()}
        onSave={vi.fn()}
      />,
    );

    await screen.findByText("notes.md");

    const descEl = container.querySelector(".lens-board-detail-description")!;
    const subtasksEl = screen.getByText("Subtasks");
    const docsEl = screen.getByText("Documents");
    const relatedEl = screen.getByText("Related");
    const discEl = container.querySelector(".lens-task-col-discussion")!;

    expect(descEl.compareDocumentPosition(subtasksEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(subtasksEl.compareDocumentPosition(docsEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(docsEl.compareDocumentPosition(relatedEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(relatedEl.compareDocumentPosition(discEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Blocked chip in meta line
    expect(screen.getByText("Blocked")).toBeTruthy();
  });

  it("shows compact document/link counts and red Blocked mark on closed rows and board cards, and nothing when empty", () => {
    const rich = makeItem("t1", "T-1", "Blocked task", {
      blocked: true,
      blockedByCount: 1,
      blockedByRefs: ["T-156"],
      documentCount: 3,
      linkCount: 2,
    });
    const empty = makeItem("t2", "T-2", "Clean task", {
      blocked: false,
      blockedByCount: 0,
      blockedByRefs: [],
      documentCount: 0,
      linkCount: 0,
    });

    const { container: rowContainer } = render(<ActionItemMeta item={rich} />);
    expect(rowContainer.querySelector("[data-assoc-docs='3']")).toBeTruthy();
    expect(rowContainer.querySelector("[data-assoc-links='2']")).toBeTruthy();
    expect(rowContainer.querySelector("[data-assoc-blocked='true']")).toBeTruthy();

    const { container: cardContainer } = render(
      <ActionCardFace
        item={rich}
        onMove={vi.fn()}
        toggleProps={{}}
        dragProps={{}}
      />,
    );
    expect(cardContainer.querySelector("[data-assoc-docs='3']")).toBeTruthy();
    expect(cardContainer.querySelector("[data-assoc-links='2']")).toBeTruthy();
    expect(cardContainer.querySelector("[data-assoc-blocked='true']")).toBeTruthy();
    expect(cardContainer.textContent).toContain("T-156");

    const { container: emptyContainer } = render(<ActionItemAssociationMeta item={empty} />);
    expect(emptyContainer.innerHTML).toBe("");
  });
});

describe("ActionBoardAssociations — Plain errors, live out-of-process refresh, document folding, and mockup alignments", () => {
  it("strips Electron/Tauri IPC bridge prefixes from association errors", async () => {
    const item = makeItem("t1", "T-1", "Main ticket");
    const other = makeItem("t2", "T-2", "Already linked ticket");
    installLensRuntime(
      createTestRuntime({
        actionItems: createMockActionItemsRuntime({
          addLink: async () => {
            throw new Error(
              "Error invoking remote method 'lens:invoke': Error: projects.action_item_link_add: These tickets are already linked.",
            );
          },
        }),
      }),
    );

    render(<ActionBoardAssociations item={item} allItems={[item, other]} />);
    const addBtn = await screen.findByRole("button", { name: /link a ticket/i });
    fireEvent.click(addBtn);
    const input = screen.getByLabelText(/ticket number or title/i);
    fireEvent.change(input, { target: { value: "T-2" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent?.trim()).toBe("These tickets are already linked.");
  });

  it("picks up out-of-process link additions on an already-open card without closing and reopening", async () => {
    vi.useFakeTimers();
    try {
      const item = makeItem("t1", "T-1", "Open card");
      let links: ActionItemLink[] = [];

      installLensRuntime(
        createTestRuntime({
          actionItems: createMockActionItemsRuntime({
            listAssociations: async () => ({
              item_id: "t1",
              documents: [],
              links: [...links],
              blocked: links.some((l) => l.kind === "blocked_by"),
              blocked_by_refs: links.filter((l) => l.kind === "blocked_by").map((l) => l.target_ref ?? ""),
            }),
          }),
        }),
      );

      render(<ActionBoardAssociations item={item} />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByText("Out-of-process blocker")).toBeNull();

      // Simulate lens_links.py writing to SQLite, staging on the board lane, and nudging the bus.
      links = [makeLink("l-ext", "blocked_by", "t99", "T-99", "Out-of-process blocker")];

      // Background safety polling is retired: advancing timers triggers zero unsolicited polls.
      await act(async () => {
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
      });
      expect(screen.queryByText("Out-of-process blocker")).toBeNull();

      // The nudged board-lane event refreshes associations immediately.
      await act(async () => {
        window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "link", change: "created" } }));
        await Promise.resolve();
      });

      expect(screen.getByText("Out-of-process blocker")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("folds non-image document rows at 5 with a clickable N more / Show less toggle", async () => {
    const item = makeItem("t1", "T-1", "Many docs");
    const docs = Array.from({ length: 7 }, (_, i) =>
      makeDoc(`d${i + 1}`, "t1", {
        target: `/home/user/docs/doc-${i + 1}.md`,
        file_name: `doc-${i + 1}.md`,
        location: "docs",
      }),
    );

    installLensRuntime(
      createTestRuntime({
        actionItems: createMockActionItemsRuntime({
          listAssociations: async () => ({
            item_id: "t1",
            documents: docs,
            links: [],
            blocked: false,
            blocked_by_refs: [],
          }),
        }),
      }),
    );

    render(<ActionBoardAssociations item={item} />);
    expect(await screen.findByText("doc-1.md")).toBeTruthy();
    expect(screen.getByText("doc-5.md")).toBeTruthy();
    expect(screen.queryByText("doc-6.md")).toBeNull();
    expect(screen.queryByText("doc-7.md")).toBeNull();

    const moreBtn = screen.getByRole("button", { name: /2 more/i });
    fireEvent.click(moreBtn);
    expect(screen.getByText("doc-6.md")).toBeTruthy();
    expect(screen.getByText("doc-7.md")).toBeTruthy();

    const lessBtn = screen.getByRole("button", { name: /show less/i });
    fireEvent.click(lessBtn);
    expect(screen.queryByText("doc-6.md")).toBeNull();
  });

  it("renders kind menu with Kind header in exact mockup order and auto-dismisses Undo after 6s", async () => {
    vi.useFakeTimers();
    try {
      const item = makeItem("t1", "T-1", "Main");
      let links: ActionItemLink[] = [makeLink("l1", "relates_to", "t2", "T-2", "Peer")];
      installLensRuntime(
        createTestRuntime({
          actionItems: createMockActionItemsRuntime({
            listAssociations: async () => ({
              item_id: "t1",
              documents: [],
              links: [...links],
              blocked: false,
              blocked_by_refs: [],
            }),
            removeLink: async (id) => {
              links = links.filter((l) => l.id !== id);
              return true;
            },
          }),
        }),
      );

      render(<ActionBoardAssociations item={item} />);
      await act(async () => {
        await Promise.resolve();
      });

      const kindBtn = screen.getByRole("button", { name: /relates to.*change/i });
      fireEvent.click(kindBtn);
      const menu = screen.getByRole("menu", { name: /kind/i });
      expect(within(menu).getByText("Kind")).toBeTruthy();
      const labels = within(menu)
        .getAllByRole("menuitem")
        .map((el) => el.textContent?.trim());
      expect(labels).toEqual([
        "blocked by",
        "blocks",
        "relates to",
        "duplicates",
        "duplicated by",
        "caused by",
        "causes",
        "Remove link",
      ]);

      // Remove link and verify Undo auto-dismisses after 6s
      fireEvent.click(within(menu).getByRole("menuitem", { name: /remove link/i }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByRole("button", { name: /^undo$/i })).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(6100);
      });
      expect(screen.queryByRole("button", { name: /^undo$/i })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
