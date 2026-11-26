import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/extensions/action-board/action-board.css";
import "@/ui/extensions/action-board/ActionBoardAssociations.css";
import "@/ui/extensions/projects-dashboard/projects-dashboard.css";
import "@/ui/features/explorer/ExplorerSurface.css";
import { createRoot } from "react-dom/client";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { EMPTY_DRAFT, type ActionItem } from "@/ui/extensions/action-board/actionBoardModel";
import { ActionDetail } from "@/ui/extensions/action-board/ActionBoardDetail";
import { BoardTicketCard } from "@/ui/extensions/action-board/ActionBoardTicketCard";
import { ActionCardFace } from "@/ui/extensions/action-board/ActionBoardCard";
import { TriageRow } from "@/ui/extensions/action-board/ActionBoardViews";
import { FileTreePane } from "@/ui/features/explorer/FileTreePane";
import type { FileTreeNode } from "@/lib/types";
import type {
  ActionItemAssociationsResult,
  ActionItemDocument,
  ActionItemDocumentImageResult,
} from "@/runtime/types/projects";

// Real 16x10 solid PNGs (valid data URLs, decoded with naturalWidth=16, naturalHeight=10).
const PNG_16X10_A =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAKCAYAAAC9vt6cAAAAFElEQVR42mNk+M9Qz0AEYBxVMAoAAMQAAf8c8m8AAAAASUVORK5CYII=";
const PNG_16X10_B =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAKCAYAAAC9vt6cAAAAFElEQVR42mP8z8BQz0AEYBxVMAoAAJcAAf9+V8UAAAAASUVORK5CYII=";

const now = Date.now();
const story: ActionItem = {
  ...EMPTY_DRAFT,
  id: "t242",
  ref: "T-242",
  title: "Message to an agy agent refused: could not cleanly clear saved draft before bus delivery",
  description:
    "Seen live 2026-11-25, four times in ten minutes, to discussion and writer. The daemon tries to clear the terminal input line before pasting, fails, and returns a plain error that is never retried.",
  status: "in_progress",
  priority: "urgent",
  labels: ["type:bug"],
  project: "Nexus",
  egregoreProjectId: "p1",
  assignee: { type: "profile", id: "discussion" },
  createdAt: now - 86_400_000,
  updatedAt: now - 600_000,
  blocked: true,
  blockedByCount: 1,
  blockedByRefs: ["T-156"],
  documentCount: 5,
  linkCount: 2,
};

const sub1: ActionItem = {
  ...EMPTY_DRAFT,
  id: "t243",
  ref: "T-243",
  title: "Retry cleared-prompt check before returning -32004",
  status: "in_progress",
  parent_id: "t242",
  project: "Nexus",
  egregoreProjectId: "p1",
  assignee: { type: "profile", id: "discussion" },
  createdAt: now - 72_000_000,
  updatedAt: now - 300_000,
};

const sub2: ActionItem = {
  ...EMPTY_DRAFT,
  id: "t244",
  ref: "T-244",
  title: "Add regression test for dimmed prompt characters",
  status: "done",
  parent_id: "t242",
  project: "Nexus",
  egregoreProjectId: "p1",
  assignee: { type: "profile", id: "prism" },
  createdAt: now - 70_000_000,
  updatedAt: now - 200_000,
};

const assocResult: ActionItemAssociationsResult = {
  item_id: "t242",
  blocked: true,
  blocked_by_refs: ["T-156"],
  documents: [
    {
      id: "doc_1",
      item_id: "t242",
      kind: "file",
      target: "/home/developer/Downloads/temp/audit.md",
      label: "",
      file_name: "audit.md",
      location: "Downloads/temp",
      exists: true,
      is_image: false,
      created_at: now - 500_000,
      created_by: "discussion",
    },
    {
      id: "doc_2",
      item_id: "t242",
      kind: "file",
      target: "/home/developer/Downloads/temp/missing-receipt.pdf",
      label: "",
      file_name: "missing-receipt.pdf",
      location: "Downloads/temp",
      exists: false,
      is_image: false,
      created_at: now - 400_000,
      created_by: "prism",
    },
    {
      id: "doc_3",
      item_id: "t242",
      kind: "url",
      target: "https://nexus.egregorelabs.io/docs",
      label: "",
      file_name: "nexus.egregorelabs.io/docs",
      location: "web",
      exists: true,
      is_image: false,
      created_at: now - 300_000,
      created_by: "operator",
    },
    {
      id: "doc_4",
      item_id: "t242",
      kind: "file",
      target: "/home/developer/Downloads/temp/after-01-630.png",
      label: "",
      file_name: "after-01-630.png",
      location: "Downloads/temp",
      exists: true,
      is_image: true,
      created_at: now - 200_000,
      created_by: "discussion",
    },
    {
      id: "doc_5",
      item_id: "t242",
      kind: "file",
      target: "/home/developer/Downloads/temp/after-04-630.png",
      label: "",
      file_name: "after-04-630.png",
      location: "Downloads/temp",
      exists: true,
      is_image: true,
      created_at: now - 100_000,
      created_by: "discussion",
    },
  ],
  links: [
    {
      id: "lnk_1",
      kind: "blocked_by",
      target_item_id: "t156",
      target_ref: "T-156",
      target_title: "Slow and stuck sends",
      target_status: "in_progress",
      target_status_kind: "active",
      target_assignee: { type: "profile", id: "discussion" },
      target_project_id: "p1",
      created_at: now - 500_000,
      created_by: "discussion",
    },
    {
      id: "lnk_2",
      kind: "relates_to",
      target_item_id: "t245",
      target_ref: "T-245",
      target_title: "A message for an agent is typed into whatever its terminal is showing",
      target_status: "in_review",
      target_status_kind: "active",
      target_assignee: { type: "profile", id: "prism" },
      target_project_id: "p1",
      created_at: now - 400_000,
      created_by: "prism",
    },
  ],
};

const fileTree: FileTreeNode = {
  name: "docs",
  path: "/home/developer/Projects/lens/docs",
  is_dir: true,
  children: [
    {
      name: "dragged-spec.md",
      path: "/home/developer/Projects/lens/docs/dragged-spec.md",
      is_dir: false,
    },
    {
      name: "architecture.md",
      path: "/home/developer/Projects/lens/docs/architecture.md",
      is_dir: false,
    },
  ],
};

let docsList: ActionItemDocument[] = [...assocResult.documents];
let nextDocSeq = 100;

const backend = createFakeActionItemsBackend();
backend.install();
backend.table.set(story.id, story);
backend.table.set(sub1.id, sub1);
backend.table.set(sub2.id, sub2);
const baseActionItems = domainActionItemsRuntime();
const comments = domainCommentsRuntime();

installLensRuntime(
  createTestRuntime({
    actionItems: {
      ...baseActionItems,
      listAssociations: async () => ({
        ...assocResult,
        documents: [...docsList],
      }),
      addDocument: async (input) => {
        const fileName = input.target.split("/").pop() || input.target;
        const created: ActionItemDocument = {
          id: `doc_${nextDocSeq++}`,
          item_id: input.item_id,
          kind: input.kind,
          target: input.target,
          label: input.label ?? "",
          file_name: fileName,
          location: input.kind === "url" ? "web" : "lens/docs",
          exists: true,
          is_image: false,
          created_at: Date.now(),
          created_by: "operator",
        };
        docsList = [...docsList, created];
        (window as unknown as { __lastAddedDoc?: unknown }).__lastAddedDoc = {
          item_id: input.item_id,
          kind: input.kind,
          target: input.target,
        };
        return created;
      },
      readDocumentImage: async (docId: string): Promise<ActionItemDocumentImageResult> => ({
        document_id: docId,
        mime_type: "image/png",
        byte_length: 95,
        data_url: docId === "doc_4" ? PNG_16X10_A : PNG_16X10_B,
      }),
    },
    comments,
  }),
);

async function seedAndRender() {
  const thread = await comments.openThread({ kind: "task", v: 1, taskId: "t242" } as never);
  await comments.append(thread.id, {
    kind: "note",
    body: "Round 4 will retry once before returning -32004.",
  } as never);

  const noop = () => undefined;

  createRoot(document.getElementById("root")!).render(
    <main style={{ padding: 12, display: "grid", gap: 20, minWidth: 0 }}>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr)",
          gap: 16,
          minWidth: 0,
        }}
      >
        <section
          data-fixture="file-tree-pane"
          style={{ minWidth: 0, height: 220, display: "grid", gridTemplateRows: "minmax(0, 1fr)" }}
        >
          <FileTreePane
            tree={fileTree}
            loading={false}
            error={null}
            activePath={null}
            onOpenFile={noop}
          />
        </section>

        <section data-fixture="open-card" className="lens-board-triage" style={{ minWidth: 0 }}>
          <div className="lens-board-triage-item" data-open="true" style={{ minWidth: 0 }}>
            <ActionDetail
              placement="list-row"
              editing={false}
              pendingSave={false}
              changingStatus={false}
              stored={story}
              draft={story}
              selected={story}
              dirty={false}
              subtasks={[sub1, sub2]}
              renderSubtask={() => null}
              projectNameById={new Map([["p1", "Nexus"]])}
              projects={[]}
              onEdit={noop}
              onCancel={noop}
              onStatusChange={noop}
              onChange={noop}
              onClose={noop}
              onDelete={noop}
              onSave={noop}
            />
          </div>
        </section>
      </div>

      <section data-fixture="closed-row" className="lens-board-triage" style={{ minWidth: 0 }}>
        <TriageRow
          item={story}
          compact
          projectColor={null}
          selected={false}
          onMove={noop}
          onSelect={noop}
        />
      </section>

      <section data-fixture="board-card" style={{ maxWidth: 320, minWidth: 0 }}>
        <article className="lens-board-kanban-card">
          <ActionCardFace
            item={story}
            subtasks={[sub1, sub2]}
            onMove={noop}
            toggleProps={{ "aria-label": "Open T-242" }}
            dragProps={{}}
          />
        </article>
      </section>
      <section data-fixture="project-card" style={{ maxWidth: 320, minWidth: 0 }}>
        <BoardTicketCard item={story} subtasks={[sub1, sub2]} now={now} selected={false}
          signals={{ needsYou: () => null, stale: () => true }} dragProps={{}} onOpen={noop}
          discussion={{ open: true, count: 123, waitingOnYou: false, preview: null, from: null, latestId: null }} />
      </section>
    </main>,
  );
}

void seedAndRender();
